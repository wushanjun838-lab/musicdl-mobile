'''
声轨 · musicdl 手机版（PWA）后端。

基于 CharlesPikachu/musicdl 仓库 examples/claudeai-modern-web-music-player
的 Flask 后端适配：保留 SSE 流式搜索、音频 Range 代理、封面/歌词接口与
下载进度契约，前端重写为手机优先的 PWA。原项目许可证为
PolyForm Noncommercial 1.0.0，仅限非商业用途（见同目录 LICENSE）。

musicdl 本体不打包进本项目：运行时从 MUSICDL_REPO 指向的本地仓库导入
（默认 ../musicdl，即与本项目同级的原仓库），其依赖见原仓库 requirements.txt。
导入采用懒加载，缺依赖时服务仍可启动并给出明确报错，不会直接崩溃。

演示模式：MUSICDL_MOCK=1 时返回本地生成的示例曲目（正弦波音频），
仅用于无外网时验证界面与接口契约，默认关闭。
'''
import hashlib
import hmac
import io
import math
import os
import re
import struct
import sys
import time
import uuid
import json
import queue
import heapq
import threading
import wave
from types import SimpleNamespace

import requests
from flask import Flask, request, Response, jsonify, send_from_directory, stream_with_context


# v27: 全局连接池复用。旧版每次探活/解析/封面都新建连接做 TLS 握手，
# 单发海棠解析实测 1.1s、复用连接 0.37s，是秒搜秒播的主要差距之一。
_HTTP = requests.Session()
try:
    _adapter = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=96, max_retries=0)
    _HTTP.mount('http://', _adapter)
    _HTTP.mount('https://', _adapter)
except Exception:
    pass
_ACTIVE_SEARCHES = [0]  # 用户搜索进行中计数，预热/后台刷新避让

# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')
DOWNLOAD_DIR = os.environ.get('MUSICDL_DOWNLOAD_DIR') or os.path.join(HERE, 'downloads')
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

# musicdl 原仓库位置：默认与本项目同级的 ../musicdl，可用 MUSICDL_REPO 覆盖
# （相对路径按本项目目录解析，方便云平台从仓库根目录启动）。
_repo_env = os.environ.get('MUSICDL_REPO')
MUSICDL_REPO = os.path.abspath(
    _repo_env if _repo_env and os.path.isabs(_repo_env)
    else os.path.join(HERE, _repo_env) if _repo_env
    else os.path.join(HERE, '..', 'musicdl'))
if MUSICDL_REPO not in sys.path and os.path.isdir(os.path.join(MUSICDL_REPO, 'musicdl')):
    sys.path.insert(0, MUSICDL_REPO)

MOCK_MODE = os.environ.get('MUSICDL_MOCK') == '1'

# 可选访问密码：设置 MUSICDL_ACCESS_PASSWORD 后，所有 /api/*（health/login 除外）
# 都需要先在前端输入密码换取 cookie，或带 X-Access-Password 头。公网部署时务必设置；
# 局域网自用可不设，行为与之前完全一致。
ACCESS_PASSWORD = os.environ.get('MUSICDL_ACCESS_PASSWORD') or ''
AUTH_COOKIE = 'musicdl_auth'
# 爱听 App 内置钥匙的哈希（v35：App 密码与 Altare 环境变量不一致导致歌词/搜索全 401）
APP_KEY_SHA256 = '1a00958f1a84dc909318b05e4bed5d535c8aff49a43fb03ecf3933be9ec88609'

# 源配置热更新（2026-12-30）：上游接口挂了只改后台环境变量/此配置并重新部署，
# App 固定走 /api/qq-search 兜底入口，不用每次发新版。
SOURCE_CONFIG = {
    'version': 1,
    'qq_search_url': os.environ.get('QQ_SEARCH_URL',
        'https://c.y.qq.com/soso/fcgi-bin/client_search_cp'),
    'qq_smartbox_url': os.environ.get('QQ_SMARTBOX_URL',
        'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg'),
}


def _auth_cookie_value():
    return hmac.new(ACCESS_PASSWORD.encode(), b'musicdl-mobile-v1',
                    hashlib.sha256).hexdigest()

# 暴露给前端的音乐源。默认开启的是 2026-12-16 在云端网络实测能搜出
# 真实歌曲的酷我 / QQ / 波点；咪咕（返回空）、网易云（超时 0 条）保留
# 为可手动开启（换到家里宽带等网络可能恢复），5sing 为翻唱源默认关。
SUPPORTED_SOURCES = {
    'QQMusicClient':      {'label': 'QQ音乐',   'short': 'QQ',      'default': False},  # v39 可手动选源，元数据直连秒显，点开洛雪解析+跨源兜底
    'KuwoMusicClient':    {'label': '酷我音乐', 'short': 'Kuwo',    'default': True},
    'BodianMusicClient':  {'label': '波点音乐', 'short': 'Bodian',  'default': True},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease', 'default': True},  # v14 海棠直连解析修通
    'QianqianMusicClient': {'label': '千千音乐', 'short': 'Qianqian', 'default': False, 'available': False},  # 线上 resolve 0/6，默认关
    'JooxMusicClient':    {'label': 'JOOX',     'short': 'JOOX',    'default': True},
    'FiveSingMusicClient': {'label': '5sing',   'short': 'FiveSing', 'default': True},
    'StreetVoiceMusicClient': {'label': '街声', 'short': 'StreetVoice', 'default': False, 'available': False},  # 实测0可播移除
    'JamendoMusicClient':     {'label': 'Jamendo', 'short': 'Jamendo', 'default': False},  # v27 实测搜中文0条且单页7s，默认关避免拖首批
    # 2026-12-16 元数据接口实测返回空（上游封/需登录），保留可手动开启：
    'MiguMusicClient':    {'label': '咪咕音乐', 'short': 'Migu',    'default': False, 'available': False},
    'KugouMusicClient':   {'label': '酷狗音乐', 'short': 'Kugou',   'default': False},  # v40 搜索直连1.1s秒显，播放接口被拦点开跨源兜底
    'SodaMusicClient':    {'label': '汽水音乐', 'short': 'Soda',    'default': False, 'available': False},
}
SOURCE_ORDER = list(SUPPORTED_SOURCES.keys())

SEARCH_SIZE_PER_SOURCE = int(os.environ.get('MUSICDL_SEARCH_SIZE', '100'))
# 两阶段搜索：第一阶段只拿元数据列表（每源多页并行，一页 50 条），
# 播放/下载链接与歌词在点击时才懒解析（见 _resolve_track）。
# v26 搜索扩量：主流源每源拉 100 条（2 页），验证可播后流式上屏，
# 首批先出、后续继续补，不再 30 首就收尾。
SEARCH_PAGE_SIZE = int(os.environ.get('MUSICDL_PAGE_SIZE', '50'))
PER_SOURCE_TIMEOUT = int(os.environ.get('MUSICDL_SOURCE_TIMEOUT', '6'))
# 缓存直链会过期：TTL 缩短，且超过 3 分钟的缓存上屏前必须同步探活过滤。
SEARCH_CACHE_TTL = int(os.environ.get('MUSICDL_SEARCH_CACHE_TTL', '1800'))
RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
}


# ---------------------------------------------------------------------------
# musicdl client manager (per-source lazy build)
#
# 不走 musicdl.MusicClient：它会 import 全部几十个源（av / yt-dlp /
# nodejs-wheel / pywidevine 等大依赖全被拉入，云端构建磁盘不够）。
# 这里用 stub 包绕开 musicdl/modules/sources 的 __init__ 注册表，
# 只 import 本项目启用的源模块；某个源缺依赖时只报该源错误，
# 不影响其他源和服务启动。部署依赖见本目录 requirements.txt（精简版）。
# ---------------------------------------------------------------------------
_SOURCE_MODULES = {
    'KuwoMusicClient': 'kuwo',
    'QQMusicClient': 'qq',
    'BodianMusicClient': 'bodian',
    'FiveSingMusicClient': 'fivesing',
    'MiguMusicClient': 'migu',
    'NeteaseMusicClient': 'netease',
    'StreetVoiceMusicClient': 'streetvoice',
    'JamendoMusicClient': 'jamendo',
    'QianqianMusicClient': 'qianqian',
    'JooxMusicClient': 'joox',
    'KugouMusicClient': 'kugou',
    'SodaMusicClient': 'soda',
}


def _stub_package(name, path):
    """Register an empty package pointing at the real directory, so
    submodule imports work without executing the real __init__.py."""
    import types
    mod = sys.modules.get(name)
    if mod is None:
        mod = types.ModuleType(name)
        mod.__path__ = [path]
        mod.__package__ = name
        sys.modules[name] = mod
        parent_name, _, attr = name.rpartition('.')
        if parent_name and parent_name in sys.modules:
            setattr(sys.modules[parent_name], attr, mod)
    return mod


def _prepare_musicdl_packages():
    pkg_root = os.path.join(MUSICDL_REPO, 'musicdl')
    if not os.path.isdir(pkg_root):
        raise RuntimeError('musicdl 未就绪：原仓库不在 %s' % MUSICDL_REPO)
    _stub_package('musicdl', pkg_root)
    _stub_package('musicdl.modules', os.path.join(pkg_root, 'modules'))
    _stub_package('musicdl.modules.sources',
                  os.path.join(pkg_root, 'modules', 'sources'))
    utils = _stub_package('musicdl.modules.utils',
                          os.path.join(pkg_root, 'modules', 'utils'))
    # SongInfo.with_valid_download_url 会懒 import tidalutils/appleutils
    # 只为 isinstance 判断，却会拉入 aigpy/pywidevine 等大依赖。
    # 本项目不用 TIDAL/Apple 源，用空类 stub 掉这两个模块。
    import types as _types
    for _name, _cls in (('tidalutils', 'StreamUrl'),
                        ('appleutils', 'DownloadItem')):
        _full = 'musicdl.modules.utils.' + _name
        if _full not in sys.modules:
            _mod = _types.ModuleType(_full)
            setattr(_mod, _cls, type(_cls, (), {}))
            sys.modules[_full] = _mod
            setattr(utils, _name, _mod)
    if not hasattr(utils, 'SongInfo'):
        # utils/__init__ 只汇总本项目源需要的工具模块（无大依赖），
        # 在 stub 命名空间里执行它，满足各源 `from ..utils import ...`。
        init_py = os.path.join(pkg_root, 'modules', 'utils', '__init__.py')
        with open(init_py, encoding='utf-8') as f:
            code = compile(f.read(), init_py, 'exec')
        exec(code, utils.__dict__)


class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._clients = {}
        self._errors = {}

    def _build(self, source):
        import importlib
        _prepare_musicdl_packages()
        module = importlib.import_module(
            'musicdl.modules.sources.' + _SOURCE_MODULES[source])
        cls = getattr(module, source)
        # 5sing/街声接口每页固定 10 条，page_size 设 10 才能正确翻页拉满；
        # 翻唱/英文源只拉 30 条，避免垃圾结果占满验证名额。
        page_size = 10 if source in ('FiveSingMusicClient', 'StreetVoiceMusicClient') else SEARCH_PAGE_SIZE
        search_size = 30 if source in ('FiveSingMusicClient', 'StreetVoiceMusicClient',
                                      'JamendoMusicClient') else SEARCH_SIZE_PER_SOURCE
        client = cls(search_size_per_source=search_size,
                     search_size_per_page=page_size,
                     max_retries=1,
                     disable_print=True,
                     work_dir=os.path.join(HERE, 'musicdl_outputs'))
        if source == 'QQMusicClient':
            # QQ 普通搜索端点实测返回空，加密端点（musics.fcg+sign）正常
            client.use_encrypted_endpoint = True
        try:
            _ad = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=32, max_retries=0)
            client.session.mount('http://', _ad)
            client.session.mount('https://', _ad)
        except Exception:
            pass
        _install_metadata_mode(client, source)
        return client

    def client(self, source):
        with self._lock:
            if source in self._clients:
                return self._clients[source]
            if source in self._errors:
                raise self._errors[source]
            try:
                client = self._build(source)
            except Exception as err:
                wrapped = RuntimeError(
                    '%s 未就绪（缺依赖或导入失败）：%s: %s'
                    % (source, type(err).__name__, err))
                self._errors[source] = wrapped
                raise wrapped
            self._clients[source] = client
            return client


MANAGER = ClientManager()

# ---------------------------------------------------------------------------
# 两阶段搜索：元数据模式 + 点击懒解析
#
# musicdl 各源 _search 的结构统一：1 次请求拿搜索列表，然后逐首调用
# _parsewiththirdpartapis/_parsewithofficialapiv1 试十几个解析接口拿直链
# （每首最长几十秒）——这是搜索慢、条数少的根源。
# 这里把 parse 方法替换成只提取元数据（歌名/歌手/专辑/封面/时长）的版本，
# _search 就变成纯列表请求：每源一页 50 条约 1-3 秒、多页并行拉满 100 条。
# 原始 search_result 存在 SongInfo.raw_data 里，点击播放/下载时
# _resolve_track 再调用类上的原始 parse 方法只解析这一首。
# ---------------------------------------------------------------------------
LAZY_URL = 'http://lazy.invalid/pending.mp3'


def _clean_text(v):
    return re.sub(r'<[^>]+>', '', str(v or '')).strip()


def _fmt_duration(sec):
    try:
        sec = int(float(sec))
    except Exception:
        return ''
    if sec <= 0:
        return ''
    return f'{sec // 60}:{sec % 60:02d}'


def _join_names(v):
    if isinstance(v, list):
        names = []
        for item in v:
            if isinstance(item, dict):
                names.append(_clean_text(item.get('name') or item.get('title')))
            else:
                names.append(_clean_text(item))
        return ' / '.join(n for n in names if n)
    if isinstance(v, dict):
        return _clean_text(v.get('name') or v.get('title'))
    return _clean_text(v)


def _meta_fields(source, sr):
    """从各源原始 search_result 提取 (歌名, 歌手, 专辑, 封面, 时长秒, id)。"""
    if not isinstance(sr, dict):
        return '', '', '', '', 0, ''
    g = sr.get
    if source == 'KuwoMusicClient':
        cover = g('hts_MVPIC') or g('albumpic') or g('pic') or ''
        if cover and not str(cover).startswith('http'):
            cover = 'https://img4.kuwo.cn/star/albumcover/300/' + str(cover).lstrip('/')
        return (_clean_text(g('SONGNAME') or g('NAME') or g('name')),
                _clean_text(g('ARTIST') or g('artist')),
                _clean_text(g('ALBUM') or g('album')), cover,
                g('DURATION') or g('duration'),
                str(g('MUSICRID') or g('musicrid') or '').removeprefix('MUSIC_'))
    if source == 'BodianMusicClient':
        return (_clean_text(g('name') or g('SONGNAME')),
                _join_names(g('artists')) or _clean_text(g('artist')),
                _clean_text(g('album')), g('albumPic120') or g('albumPic') or '',
                g('duration'), str(g('id') or g('musicRid') or ''))
    if source == 'QQMusicClient':
        album = g('album') if isinstance(g('album'), dict) else {}
        alb_mid = album.get('mid') or g('albummid') or ''
        cover = (f'https://y.gtimg.cn/music/photo_new/T002R300x300M000{alb_mid}.jpg'
                 if alb_mid else '')
        return (_clean_text(g('name') or g('title')),
                _join_names(g('singer')),
                _clean_text(album.get('name') or album.get('title') or g('albumname')),
                cover, g('interval'), str(g('mid') or g('songmid') or g('id') or ''))
    if source == 'NeteaseMusicClient':
        al = g('al') if isinstance(g('al'), dict) else {}
        return (_clean_text(g('name')), _join_names(g('ar')),
                _clean_text(al.get('name')), ((al.get('picUrl') or '') + '?param=200y200' if al.get('picUrl') else ''),
                (g('dt') or 0) / 1000 if g('dt') else 0, str(g('id') or ''))
    if source == 'FiveSingMusicClient':
        return (_clean_text(g('songName')), _clean_text(g('singer')),
                _clean_text(g('originSinger')), '', 0, str(g('songId') or ''))
    if source == 'StreetVoiceMusicClient':
        return (_clean_text(g('title')), _clean_text(g('artist')), '',
                g('cover_url') or '', 0, str(g('song_id') or ''))
    if source == 'JamendoMusicClient':
        cover = g('cover') if isinstance(g('cover'), dict) else {}
        cover_url = ''
        if cover:
            small = cover.get('small') if isinstance(cover.get('small'), dict) else {}
            cover_url = small.get('size300') or small.get('size130') or small.get('size100') or ''
        return (_clean_text(g('name')), _join_names(g('artist')),
                _join_names(g('album')), cover_url, g('duration'), str(g('id') or ''))
    if source == 'QianqianMusicClient':
        return (_clean_text(g('title')), _join_names(g('artist')),
                _clean_text(g('albumTitle')), g('pic') or '',
                g('duration'), str(g('id') or g('assetId') or ''))
    if source == 'JooxMusicClient':
        images = g('images') if isinstance(g('images'), list) else []
        cover = ''
        _imgs = [i for i in images if isinstance(i, dict) and i.get('url')]
        _imgs.sort(key=lambda i: i.get('width', 0) or 9999)
        for img in _imgs:
            cover = img['url']
            if (img.get('width', 0) or 0) >= 200:
                break
        return (_clean_text(g('name')), _join_names(g('artist_list')),
                _clean_text(g('album_name')), cover,
                g('play_duration'), str(g('id') or ''))
    if source == 'MiguMusicClient':
        return (_clean_text(g('songName') or g('name')),
                _join_names(g('singerList') or g('singers')),
                _clean_text(g('albumName') or g('album')), g('cover') or g('pic') or '',
                g('duration'), str(g('copyrightId') or g('id') or ''))
    if source == 'KugouMusicClient':
        return (_clean_text(g('SongName') or g('songname') or g('name')),
                _clean_text(g('SingerName') or g('singername')),
                _clean_text(g('AlbumName') or g('album_name')), '',
                g('Duration') or g('duration'), str(g('FileHash') or g('hash') or g('id') or ''))
    if source == 'SodaMusicClient':
        track = {}
        entity = g('entity') if isinstance(g('entity'), dict) else {}
        if isinstance(entity.get('track'), dict):
            track = entity['track']
        return (_clean_text(track.get('name') or g('name')),
                _join_names(track.get('artists')), '', '',
                track.get('duration'), str(track.get('id') or g('id') or ''))
    return (_clean_text(g('name') or g('title') or g('song_name')),
            _join_names(g('artist') or g('singers')), _clean_text(g('album')),
            g('cover_url') or g('cover') or '', g('duration'), str(g('id') or ''))


def _install_metadata_mode(client, source):
    """把 client 实例的 parse 方法换成元数据版；原始方法仍在类上供懒解析。"""
    utils = sys.modules.get('musicdl.modules.utils')
    SongInfo = getattr(utils, 'SongInfo', None)
    if SongInfo is None:
        return

    def meta_parse(search_result=None, **_kw):
        name, singers, album, cover, dur, ident = _meta_fields(source, search_result)
        return SongInfo(
            source=source, raw_data={'search': search_result, 'download': {}, 'lyric': {}},
            song_name=name or '未知曲目', singers=singers or '未知艺人',
            album=album, ext='', file_size='', identifier=ident or None,
            duration_s=int(float(dur)) if dur else None,
            duration=_fmt_duration(dur), lyric=None, cover_url=cover or None,
            download_url=LAZY_URL, download_url_status={'ok': True, 'lazy': True})

    for name in dir(client):
        if name.startswith('_parsewith'):
            setattr(client, name, meta_parse)


def _is_lazy(song_info):
    return getattr(song_info, 'download_url', None) == LAZY_URL



def _duration_sec(song):
    v=getattr(song,'duration_s',None)
    if v:
        try:return float(v)
        except:pass
    d=str(getattr(song,'duration','') or '')
    parts=[x for x in d.split(':') if x.strip().isdigit()]
    if parts:
        sec=0
        for x in parts:sec=sec*60+int(x)
        return sec
    return 0

# 浏览器可直接解码、且体积适合手机秒播的格式。flac/ape/wav 无损文件大、
# 部分浏览器解不了，是"显示了却播不了/转圈"的主因之一，一律不进列表，
# 解析时优先要 mp3。加密格式（mgg/ncm 等）魔数不匹配也会被拒。
PLAYABLE_FORMATS = {'mp3', 'm4a', 'aac', 'ogg'}
_PROBE_SEM = threading.Semaphore(32)

def _audio_format(chunk):
    """按文件头魔数判真实格式，不信扩展名/Content-Type。"""
    if not chunk or len(chunk) < 4:
        return ''
    if chunk[:3] == b'ID3' or (chunk[0] == 0xFF and (chunk[1] & 0xE0) == 0xE0):
        return 'mp3'
    if chunk[4:8] in (b'ftyp', b'moov', b'mdat', b'free'):
        return 'm4a'
    if chunk[:4] == b'OggS':
        return 'ogg'
    if chunk[:4] == b'fLaC':
        return 'flac'
    if chunk[:4] == b'RIFF':
        return 'wav'
    return ''

def _probe_range(url, headers, cookies, range_header, timeout=2.0):
    h = {'Range': range_header, 'User-Agent': 'Mozilla/5.0'}
    if headers:
        h.update({k: v for k, v in headers.items() if k.lower() not in ('range', 'host')})
    with _PROBE_SEM:
        r = _HTTP.get(url, headers=h, cookies=cookies or {},
                      timeout=(min(1.5, timeout), max(0.4, timeout)), verify=False, stream=True)
        try:
            chunk = next(r.iter_content(8192), b'') or b''
            return r.status_code, dict(r.headers), chunk
        finally:
            r.close()

def _probe_audio(url, headers=None, cookies=None, strict=True, deadline=None):
    """逐首真拉音频验证可播，返回 (ok, total, fmt)。
    strict（上屏前必须过）：Range 请求必须回 206、总大小已知、
    文件头是浏览器可解码格式、且文件尾部 Range 也能拉到
    （只拉首字节会放行"头能拉、播几秒就断"的半死链）。
    非 strict 只用于播放时快速探活。"""
    if not isinstance(url, str) or not url.startswith('http'):
        return False, 0, ''
    try:
        _remain = (deadline - time.time()) if deadline else 4.0
        if _remain < 0.6:
            return False, 0, ''
        status, resp_headers, chunk = _probe_range(
            url, headers, cookies, 'bytes=0-2047', timeout=max(0.8, min(1.5, _remain)))
        if strict and status != 206:
            return False, 0, ''
        if status not in (200, 206):
            return False, 0, ''
        total = 0
        cr = resp_headers.get('Content-Range', '')
        if '/' in cr:
            try:
                total = int(cr.rsplit('/', 1)[1])
            except Exception:
                total = 0
        if not total and status == 200:
            try:
                total = int(resp_headers.get('Content-Length') or 0)
            except Exception:
                total = 0
        fmt = _audio_format(chunk)
        if fmt not in PLAYABLE_FORMATS or len(chunk) < 512:
            return False, total, fmt
        if strict:
            if total <= 0:
                return False, 0, fmt
            if total >= 1800 * 1024:
                return True, total, fmt  # v32 大小已过试听门槛，省尾部一轮往返提速
            # 尾部探活：完整文件可达，不是只有试听片段/截断文件
            tail_start = max(0, total - 1024)
            _remain = (deadline - time.time()) if deadline else 2.0
            if _remain < 0.4:
                return False, total, fmt
            status2, _h2, chunk2 = _probe_range(
                url, headers, cookies, f'bytes={tail_start}-',
                timeout=max(0.8, min(1.5, _remain)))
            if status2 != 206 or len(chunk2) < 512:
                return False, total, fmt
        return True, total, fmt
    except Exception:
        return False, 0, ''

def _audio_total(url):
    ok, total, _fmt = _probe_audio(url)
    return total if ok else 0

def _is_preview(song, total=None):
    """试听/片段判定：时长与文件大小对不上就不显示。"""
    dur = _duration_sec(song)
    if total is None:
        fs = str(getattr(song, 'file_size', '') or '').upper()
        try:
            n = float(''.join(c for c in fs if c.isdigit() or c == '.'))
            total = int(n * (1024 * 1024 if 'MB' in fs else 1024 if 'KB' in fs else 1))
        except Exception:
            total = 0
    if not total:
        return True  # 大小未知无法证明是完整版，宁可不显示
    # v32 试听硬门槛：30 秒试听即使 320kbps 也只有约 1.2MB，
    # 完整单曲（>=90 秒、128kbps）至少约 1.44MB。低于 1.8MB 一律拒绝，
    # 不管元数据时长写得多好看（海棠 wy hq 档 481KB 试听就是这样漏的）。
    if total < 1800 * 1024:
        return True
    if dur and dur < 60:
        return True  # 太短，多为片段/铃声
    if dur:
        # 完整版 128kbps 约 16KB/s；下限 9KB/s 拦低码率试听/截断，
        # 上限防无损冒充 mp3（320kbps 约 40KB/s）。
        return total < dur * 9000 or total > dur * 55000
    # 时长未知：至少 2.5MB（128kbps 约 160 秒）才可能是完整歌曲
    return total < 2500 * 1024

# 直连解析接口并发限流：此前 8 个验证线程同时打解析接口会互相拖慢到
# 全部超时（首批 17 秒才出、酷我整源被拖没），限到 6 并发 + 超时重试一次。
_DIRECT_SEM = threading.Semaphore(6)  # v36 并发提速  # v31 实测海棠10并发全超时，限4并发保单发成功率
DIRECT_SOURCES = ('KuwoMusicClient', 'BodianMusicClient', 'NeteaseMusicClient')

_RESOLVE_CACHE = {}   # (kind,rid) -> (ts, url, total, fmt) 已严格探活
_RESOLVE_CACHE_LOCK = threading.Lock()

def _haitang_url(kind, rid, level, timeout):
    """单次尝试、连接池复用、信号量等待计入超时。旧版重试2次x2档位
    且排队不计超时，单首验证可堵 16 秒以上。"""
    if timeout < 0.8:
        return None
    url = f'https://musicapi.haitangw.net/music/{kind}.php?id={rid}&level={level}&type=json'
    ua = {'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                        'AppleWebKit/537.36 Chrome/148.0.0.0 Safari/537.36'}
    if not _DIRECT_SEM.acquire(timeout=timeout):
        return None
    try:
        r = _HTTP.get(url, headers=ua, timeout=max(0.8, timeout), verify=False)
        data = r.json()
        url2 = ((data.get('data') or {}).get('url') or '')
        return url2 if isinstance(url2, str) and url2.startswith('http') else None
    except Exception as err:
        print(f'[direct] {kind} {rid} 解析失败: {type(err).__name__}',
              file=sys.stderr, flush=True)
        return None
    finally:
        _DIRECT_SEM.release()

def _direct_resolve(entry, timeout=6):
    """酷我/波点/网易云直连解析，只取 mp3 档位（higher/exhigh 均为
    320k mp3），不再竞速 flac——无损大文件是手机播不动的主因之一。
    拿到链接后立即严格探活（206+格式+完整大小+尾部），不过不算解析成功。"""
    import copy as _copy
    song = entry['song_info']; source = entry['source']
    if source not in DIRECT_SOURCES:
        return None
    sr = (getattr(song, 'raw_data', None) or {}).get('search') or {}
    rid = str(sr.get('MUSICRID') or sr.get('musicrid') or sr.get('id') or
              getattr(song, 'identifier', '') or '').removeprefix('MUSIC_')
    if not rid or not rid.isdigit():
        return None
    # 128k standard 体积小、点播秒开且仍是完整版；失败再升 higher。
    # 酷我/波点同 rid 共享已探活缓存，重复搜/同歌跨源秒回。
    kind, levels = ('wy', ('higher', 'exhigh')) if source == 'NeteaseMusicClient' \
        else ('kw', ('standard', 'higher'))
    with _RESOLVE_CACHE_LOCK:
        hit = _RESOLVE_CACHE.get((kind, rid))
    if hit and time.time() - hit[0] < 600 and not _is_preview(song, hit[2]):
        resolved = _copy.copy(song)
        resolved.download_url = hit[1]
        resolved.ext = hit[3] or 'mp3'
        resolved.download_url_status = {'ok': True, 'direct': True, 'cached': True}
        resolved.file_size = f"{hit[2] / 1048576:.2f} MB"
        entry['fmt'] = hit[3]
        entry['verified_at'] = hit[0]
        return resolved
    deadline = time.time() + timeout
    for level in levels:
        remain = deadline - time.time()
        if remain < 1.5:
            break
        url2 = _haitang_url(kind, rid, level, min(remain, 2.5))
        if not url2:
            continue
        ok, total, fmt = _probe_audio(url2, deadline=deadline)
        if ok and not _is_preview(song, total):
            resolved = _copy.copy(song)
            resolved.download_url = url2
            resolved.ext = fmt or 'mp3'
            resolved.download_url_status = {'ok': True, 'direct': True}
            resolved.file_size = f"{total / 1048576:.2f} MB"
            entry['fmt'] = fmt
            entry['verified_at'] = time.time()
            with _RESOLVE_CACHE_LOCK:
                if len(_RESOLVE_CACHE) > 2000:
                    _RESOLVE_CACHE.clear()
                _RESOLVE_CACHE[(kind, rid)] = (time.time(), url2, total, fmt)
            return resolved
        # 试听/死链：换一档再试
    return None

# v28 补充源（2026-12-18 实测，见报告）：GD音乐台 music-api.gdstudio.xyz
# 仅作兜底/加速，不替代现有源。实测：joox 搜「晴天」首条原唱、url br=128
# 解析 0.36-0.62s、206 完整 mp3 4.12MB（现版 musicdl JOOX 走 GD 要 br=999
# 无损，大文件被格式过滤，是 JOOX 几乎不出结果的主因）；netease url br=320
# 完整版（网易云官方 player/url 实测 code=404 无链接）。GD 有约 50 次/5 分钟
# 限流（实测连续请求后返回空），故：只在现有解析失败/JOOX 时用、429 后
# 全局冷却 5 分钟、失败一律回退原有解析，绝不堵搜索流水线。
_GD_COOLDOWN_UNTIL = [0.0]
_GD_SEM = threading.Semaphore(6)  # v36 并发提速

def _gd_url(source, rid, br, timeout):
    if time.time() < _GD_COOLDOWN_UNTIL[0] or timeout < 0.8:
        return None
    if not _GD_SEM.acquire(timeout=timeout):
        return None
    try:
        r = _HTTP.get('https://music-api.gdstudio.xyz/api.php',
                      params={'types': 'url', 'source': source, 'id': rid, 'br': br},
                      headers={'User-Agent': 'Mozilla/5.0',
                               'Referer': 'https://music.gdstudio.xyz/'},
                      timeout=max(0.8, timeout), verify=False)
        if r.status_code == 429:
            _GD_COOLDOWN_UNTIL[0] = time.time() + 300
            return None
        data = r.json()
        url2 = data.get('url') if isinstance(data, dict) else ''
        return url2 if isinstance(url2, str) and url2.startswith('http') else None
    except Exception:
        return None
    finally:
        _GD_SEM.release()

def _gd_resolve(entry, timeout=4):
    """GD 兜底解析：JOOX（br=128 mp3 秒播）/ 网易云（海棠失败时）。
    拿到链接后与直连源一样严格探活（206+格式+完整大小+尾部）。"""
    import copy as _copy
    song = entry['song_info']; source = entry['source']
    gd_source = {'JooxMusicClient': 'joox', 'NeteaseMusicClient': 'netease'}.get(source)
    if not gd_source:
        return None
    sr = (getattr(song, 'raw_data', None) or {}).get('search') or {}
    rid = str(sr.get('id') or getattr(song, 'identifier', '') or '')
    if not rid:
        return None
    deadline = time.time() + timeout
    for br in (128, 320):
        remain = deadline - time.time()
        if remain < 1.2:
            break
        url2 = _gd_url(gd_source, rid, br, min(remain, 1.8))
        if not url2:
            continue
        ok, total, fmt = _probe_audio(url2, deadline=deadline)
        if ok and not _is_preview(song, total):
            resolved = _copy.copy(song)
            resolved.download_url = url2
            resolved.ext = fmt or 'mp3'
            resolved.download_url_status = {'ok': True, 'gd': True}
            resolved.file_size = f"{total / 1048576:.2f} MB"
            entry['fmt'] = fmt
            entry['verified_at'] = time.time()
            return resolved
    return None


# ---------------------------------------------------------------------------
# v32 洛雪 LX Music 风格多线路解析（公开自定义源线路实测后接入，无他人
# cookie/会员）：Dialen/Huibq 等洛雪源本质是多线路回退链+验真。实测
# 2026-12-18：kw 星海 yy.kxwa.top 1.9s、海棠 kw 1.38s；wy 海棠
# wy_song_kw standard 完整版 4.12MB（hq 档 481KB 是 30 秒试听，绝不接）；
# tx vkeys quality=6 1.53s 完整版。全部经 _probe_audio+_is_preview 验真。
_LX_SEM = threading.Semaphore(6)  # v36 并发提速
def _lx_get_json(url, params=None, headers=None, timeout=3.0):
    if timeout < 0.8 or not _LX_SEM.acquire(timeout=timeout):
        return None
    try:
        h = {'User-Agent': 'Mozilla/5.0'}
        if headers: h.update(headers)
        r = _HTTP.get(url, params=params, headers=h, timeout=max(0.8, timeout), verify=False)
        return r.json()
    except Exception:
        return None
    finally:
        _LX_SEM.release()

def _lx_url_candidates(entry, timeout):
    """按洛雪线路表返回候选直链生成器列表（kw/wy/tx）。"""
    song = entry['song_info']; source = entry['source']
    sr = (getattr(song, 'raw_data', None) or {}).get('search') or {}
    rid = str(sr.get('MUSICRID') or sr.get('musicrid') or sr.get('id') or
              sr.get('songmid') or getattr(song, 'identifier', '') or '').removeprefix('MUSIC_')
    name = str(getattr(song, 'song_name', '') or '')
    singer = str(getattr(song, 'singers', '') or '')
    cands = []
    if source in ('KuwoMusicClient', 'BodianMusicClient') and rid.isdigit():
        def kw_xinghai():
            d = _lx_get_json('https://yy.kxwa.top/lx/api/',
                {'source': 'kw', 'quality': '128k', 'songmid': rid, 'name': name, 'singer': singer},
                timeout=min(timeout, 3.0))
            return d.get('url') if isinstance(d, dict) and d.get('code') == 200 else None
        cands.append(kw_xinghai)
    elif source == 'NeteaseMusicClient' and rid.isdigit():
        def wy_haitang():
            # 只接 standard 完整版；hq 档是 30 秒试听，永不接入
            d = _lx_get_json('https://musicapi.haitangw.net/music/wy_song_kw.php',
                {'id': rid, 'level': 'standard'},
                {'Referer': 'https://music.163.com/'}, timeout=min(timeout, 3.0))
            return ((d.get('data') or {}).get('url')) if isinstance(d, dict) else None
        cands.append(wy_haitang)
    elif source == 'QQMusicClient' and rid:
        def tx_vkeys():
            d = _lx_get_json('https://api.vkeys.cn/music/tencent/song/link',
                {'mid': rid, 'quality': 6}, {'Referer': 'https://y.qq.com/'},
                timeout=min(timeout, 3.0))
            return ((d.get('data') or {}).get('url')) if isinstance(d, dict) and d.get('code') == 0 else None
        def tx_xunhuisi():
            d = _lx_get_json('https://api.xunhuisi.store/API/QQMusic/Song.php',
                {'mid': rid, 'type': 'json'}, timeout=min(timeout, 3.5))
            return d.get('music_url') if isinstance(d, dict) else None
        cands.extend([tx_vkeys, tx_xunhuisi])
    return cands

def _lx_resolve(entry, timeout=4):
    """洛雪线路并行竞速，任一验真完整版即用。"""
    import copy as _copy
    cands = _lx_url_candidates(entry, timeout)
    if not cands:
        return None
    song = entry['song_info']
    deadline = time.time() + timeout
    result = {}
    def run(fn):
        try:
            url = fn()
            if not isinstance(url, str) or not url.startswith('http'):
                return
            ok, total, fmt = _probe_audio(url, deadline=deadline)
            if ok and not _is_preview(song, total) and 'song' not in result:
                resolved = _copy.copy(song)
                resolved.download_url = url
                resolved.ext = fmt or 'mp3'
                resolved.download_url_status = {'ok': True, 'lx': True}
                resolved.file_size = f"{total / 1048576:.2f} MB"
                entry['fmt'] = fmt
                entry['verified_at'] = time.time()
                result['song'] = resolved
        except Exception:
            pass
    ts = [threading.Thread(target=run, args=(fn,), daemon=True) for fn in cands]
    for t in ts: t.start()
    while time.time() < deadline and 'song' not in result and any(t.is_alive() for t in ts):
        time.sleep(0.03)
    return result.get('song')


def _resolve_track(entry, timeout=8, fast=False):
    """解析播放直链。fast=True（搜索验证阶段）：直连源只走直连，
    失败立刻放弃，绝不用官方解析的十几秒堵住验证流水线；
    点击播放/重播时 fast=False，才走官方解析兜底。"""
    song = entry['song_info']
    if not _is_lazy(song):
        return song
    with entry['resolve_lock']:
        song = entry['song_info']
        if not _is_lazy(song):
            return song
        source = entry['source']
        started = time.time()
        if source == 'KugouMusicClient':
            return song  # 酷狗播放接口 errcode 被拦，直接跨源兜底完整版
        if source == 'QQMusicClient':
            lx = _lx_resolve(entry, timeout=min(timeout, 2.0))
            if lx is not None:
                entry['song_info'] = lx
                return lx
            return song  # v39 QQ 官方解析十几秒且多失败，直接跨源兜底更快
        # v42 点播首字节：所有线路并行竞速、总时限封顶。旧版酷我串行
        # 海棠(两档+探活)->洛雪，实测首字节 9-12s；网易云竞速失败后又
        # 串行 GD 重来一遍。单首点击并行两线不会打爆上游（搜索验证
        # 阶段 fast 仍走原路），谁先验真完整版用谁。
        _race_fns = []
        if source == 'NeteaseMusicClient':
            _race_fns = [lambda: _lx_resolve(entry, timeout=2.4),
                         lambda: _gd_resolve(entry, timeout=2.4),
                         lambda: _direct_resolve(entry, timeout=2.4)]
        elif source in ('KuwoMusicClient', 'BodianMusicClient'):
            _race_fns = [lambda: _direct_resolve(entry, timeout=2.4),
                         lambda: _lx_resolve(entry, timeout=2.4)]
        elif source == 'JooxMusicClient':
            _race_fns = [lambda: _gd_resolve(entry, timeout=2.4)]
        if _race_fns:
            race = {}
            def _race(fn):
                try:
                    r = fn()
                    if r is not None and 'song' not in race:
                        race['song'] = r
                except Exception:
                    pass
            ts = [threading.Thread(target=_race, args=(fn,), daemon=True)
                  for fn in _race_fns]
            for t in ts: t.start()
            deadline = time.time() + min(timeout, 2.6)
            while time.time() < deadline and 'song' not in race and any(t.is_alive() for t in ts):
                time.sleep(0.02)
            if 'song' in race:
                entry['song_info'] = race['song']
                return race['song']
            if source in DIRECT_SOURCES or source == 'JooxMusicClient':
                return song  # 竞速失败直接跨源兜底，不再官方解析拖十几秒
        if fast and source in DIRECT_SOURCES:
            return song
        remain = timeout - (time.time() - started)
        if remain < 1.5:
            return song
        client = MANAGER.client(source)
        sr = (getattr(song, 'raw_data', None) or {}).get('search')
        result = {}

        def work():
            cls = type(client)
            cands = {}
            def run_third():
                fn = getattr(cls, '_parsewiththirdpartapis', None)
                if fn is None: return
                try: cands['third'] = fn(client, search_result=sr, request_overrides={})
                except Exception: pass
            def run_official():
                for name in ('_parsewithofficialapiv1', '_parsewithofficialnonvipapiv1',
                             '_parsewithofficialvipapiv1'):
                    fn = getattr(cls, name, None)
                    if fn is None: continue
                    cand = None
                    for kw in ({'song_info_flac': None, 'lossless_quality_is_sufficient': True},
                               {'song_info_flac': None}):
                        try:
                            cand = fn(client, search_result=sr, request_overrides={}, **kw); break
                        except TypeError: continue
                        except Exception: break
                    if cand is not None and getattr(cand, 'with_valid_download_url', False) and not _is_lazy(cand):
                        cands['official'] = cand; return
                    if cand is not None and 'official' not in cands:
                        cands['official'] = cand
            ts = [threading.Thread(target=run_third, daemon=True),
                  threading.Thread(target=run_official, daemon=True)]
            for t in ts: t.start()
            deadline = time.time() + remain
            while time.time() < deadline:
                for cand in cands.values():
                    if cand is not None and not _is_lazy(cand) and getattr(cand, 'with_valid_download_url', False):
                        result['song'] = cand; return
                if not any(t.is_alive() for t in ts): break
                time.sleep(0.05)
            for cand in cands.values():
                if cand is not None and not _is_lazy(cand) and getattr(cand, 'with_valid_download_url', False):
                    result['song'] = cand; return

        t = threading.Thread(target=work, daemon=True)
        t.start()
        t.join(remain + 0.5)
        resolved = result.get('song')
        if resolved is not None and not _is_lazy(resolved):
            _ok, _total, _fmt = _probe_audio(getattr(resolved, 'download_url', ''))
            if not _ok or _is_preview(resolved, _total):
                resolved = None  # 死链/试听/不可解码格式一律拒绝
            else:
                resolved.ext = _fmt or resolved.ext
                resolved.file_size = f"{_total / 1048576:.2f} MB"
                entry['fmt'] = _fmt
                entry['verified_at'] = time.time()
        if resolved is not None and not _is_lazy(resolved) \
                and getattr(resolved, 'with_valid_download_url', False):
            for field in ('cover_url', 'song_name', 'singers', 'album',
                          'duration', 'duration_s'):
                if not getattr(resolved, field, None) and getattr(song, field, None):
                    setattr(resolved, field, getattr(song, field))
            entry['song_info'] = resolved
            headers = dict(getattr(client, 'default_download_headers', {}) or {})
            headers.update(dict(getattr(resolved, 'default_download_headers', {}) or {}))
            cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
            cookies.update(dict(getattr(resolved, 'default_download_cookies', {}) or {}))
            entry['headers'], entry['cookies'] = headers, cookies
            return resolved
        return song

def _refresh_entry(entry, timeout=9):
    """直链过期/失效时用原始元数据重新解析一遍（播放时兜底，
    不再把过期链接直接喂给播放器）。"""
    meta = entry.get('meta_song')
    if meta is None:
        return False
    if not _is_lazy(meta):
        # 缓存恢复的曲目没有懒解析元数据，但有 identifier 可直连重解析
        ident = getattr(meta, 'identifier', None)
        if not ident:
            return False
        import copy as _copy
        meta = _copy.copy(meta)
        meta.download_url = LAZY_URL
        if not (getattr(meta, 'raw_data', None) or {}).get('search'):
            meta.raw_data = {'search': {'id': ident, 'songId': ident,
                                        'MUSICRID': ident}}
    tmp = dict(entry)
    tmp['song_info'] = meta
    tmp['resolve_lock'] = threading.Lock()
    song = _resolve_track(tmp, timeout=timeout, fast=False)
    if _is_lazy(song):
        return False
    ok, _total, fmt = _probe_audio(getattr(song, 'download_url', ''),
                                   tmp.get('headers'), tmp.get('cookies'))
    if not ok or _is_preview(song, _total):
        return False
    entry['song_info'] = song
    entry['headers'] = tmp.get('headers') or {}
    entry['cookies'] = tmp.get('cookies') or {}
    entry['fmt'] = fmt
    entry['verified_at'] = time.time()
    return True


# 各源播放解析可靠性（2026-12-16 线上实测：酷我6/6、JOOX6/6、波点5/6、
# 网易云3/6、QQ0/6、千千0/6）。搜索只显示验证可播的歌，排序优先可靠源。
SOURCE_RELIABILITY = {
    'KuwoMusicClient': 40, 'BodianMusicClient': 35, 'JooxMusicClient': 5,
    'JamendoMusicClient': -15, 'StreetVoiceMusicClient': 0,
    'FiveSingMusicClient': -45, 'NeteaseMusicClient': 30,
    'QQMusicClient': -40, 'QianqianMusicClient': -40,
    'MiguMusicClient': -20, 'KugouMusicClient': -20, 'SodaMusicClient': -20,
}
# v26 扩量：最多验证出 80 首可播、尝试 240 首，12 个验证线程流式上屏。
VERIFY_WORKERS = int(os.environ.get('MUSICDL_VERIFY_WORKERS', '8'))  # v36 首批提速  # 直连快车道
SLOW_VERIFY_WORKERS = int(os.environ.get('MUSICDL_SLOW_VERIFY_WORKERS', '4'))  # JOOX/5sing 慢车道，不堵直连源
VERIFY_MAX_PLAYABLE = int(os.environ.get('MUSICDL_VERIFY_MAX', '200'))  # v33 显示全部：80首封顶是显示不全主因
VERIFY_MAX_ATTEMPTS = int(os.environ.get('MUSICDL_VERIFY_ATTEMPTS', '600'))
RESOLVE_TIMEOUT = float(os.environ.get('MUSICDL_RESOLVE_TIMEOUT', '4'))
SLOW_RESOLVE_TIMEOUT = float(os.environ.get('MUSICDL_SLOW_RESOLVE_TIMEOUT', '5'))

# 硬垃圾：直接不进验证队列，不占名额、不上屏
_JUNK_RE = re.compile(
    r'串烧|合集|慢摇|伴奏|铃声|dj版|dj 版|remix|钢琴版|钢琴曲|口琴|游戏带|'
    r'纯音乐版|加速版|慢速版|剪辑版|片段|试听|demo', re.I)

def _is_junk(song_info, keyword=''):
    name = _clean_text(getattr(song_info, 'song_name', ''))
    m = _JUNK_RE.search(name)
    if m and m.group(0).lower() not in (keyword or '').lower():
        return True
    if name.count('+') >= 2:  # 多首拼起来的串烧
        return True
    dur = _duration_sec(song_info)
    if dur and (dur < 60 or dur > 720):
        return True
    return False

# 繁->简常用字：JOOX 等源歌名/歌手多为繁体（周杰倫/告白氣球/海闊天空），
# 不归一则精确匹配恒失败，原唱被翻唱压到后面（v29 线上实测前 5 全是翻唱）。
_TRAD_PAIRS = (
    '倫伦氣气闊阔麼么這这們们來来時时還还過过說说讓让會会愛爱夢梦傷伤'
    '離离別别淚泪風风雲云飛飞鳥鸟魚鱼馬马龍龙鳳凤樂乐聽听聲声華华國国'
    '萬万與与為为無无開开關关門门間间陽阳陰阴電电話话語语認认識识記记'
    '憶忆懷怀戀恋歡欢慶庆節节禮礼見见觀观視视覺觉親亲牽牵靈灵魂魂長长'
    '遠远邊边裡里裏里後后現现实實真真假假錯错對对難难輕轻靜静動动搖摇'
    '轉转变變顏颜紅红藍蓝綠绿黃黄銀银鐵铁鋼钢絃弦詞词調调韻韵島岛嶼屿'
    '灣湾橋桥樓楼窗窗簾帘燈灯燭烛煙烟霧雾雪雪霜霜霞霞虹虹燦灿爛烂輝辉'
    '閃闪爍烁傑杰偉伟強强剛刚勇勇毅毅堅坚韌韧柔柔軟软溫温暖暖涼凉熱热'
    '燙烫冰冰凍冻結结緣缘運运福福禍祸災灾險险陳陈劉刘張张楊杨吳吴鄭郑'
    '馮冯蔣蒋韓韩鄧邓蕭萧蘇苏盧卢許许呂吕嚴严魏魏謝谢鄒邹喻喻竇窦章章'
    '潘潘葛葛奚奚范范彭彭魯鲁韋韦昌昌苗苗俞俞袁袁柳柳鮑鲍費费廉廉岑岑'
    '薛薛雷雷賀贺倪倪湯汤滕滕殷殷羅罗畢毕郝郝鄔邬常常傅傅卞卞齊齐康康'
    '顧顾孟孟穆穆尹尹姚姚邵邵湛湛汪汪祁祁禹禹狄狄貝贝臧臧計计伏伏戴戴'
    '談谈茅茅龐庞熊熊紀纪舒舒屈屈項项祝祝董董梁梁阮阮閔闵席席麻麻賈贾'
    '婁娄危危童童郭郭梅梅盛盛刁刁鍾钟徐徐邱邱駱骆夏夏蔡蔡樊樊凌凌霍霍'
    '虞虞柯柯管管莫莫經经房房裘裘繆缪解解應应宗宗宣宣賁贲郁郁單单杭杭'
    '洪洪諸诸崔崔吉吉鈕钮龔龚程程嵇嵇邢邢滑滑裴裴陸陆榮荣翁翁荀荀惠惠'
    '甄甄麴曲封封芮芮羿羿儲储靳靳汲汲邴邴糜糜松松段段富富巫巫烏乌焦焦'
    '牧牧隗隗谷谷車车侯侯宓宓蓬蓬郗郗班班仰仰秋秋仲仲宮宫寧宁仇仇欒栾'
    '暴暴甘甘鈄钭厲厉戎戎祖祖武武符符景景詹詹束束葉叶幸幸韶韶郜郜黎黎'
    '薊蓟薄薄印印宿宿懷怀蒲蒲邰邰從从鄂鄂索索咸咸籍籍賴赖卓卓藺蔺屠屠'
    '蒙蒙池池喬乔鬱郁胥胥蒼苍雙双聞闻莘莘黨党翟翟譚谭貢贡勞劳逄逄姬姬'
    '申申扶扶堵堵冉冉宰宰酈郦雍雍郤郤璩璩桑桑桂桂濮濮牛牛壽寿通通扈扈'
    '燕燕冀冀郟郏浦浦尚尚農农莊庄晏晏柴柴瞿瞿閻阎充充慕慕連连茹茹習习'
    '宦宦艾艾容容向向古古慎慎戈戈廖廖庾庾終终暨暨居居衡衡步步都都耿耿'
    '滿满弘弘匡匡寇寇廣广祿禄闕阙東东歐欧殳殳沃沃利利蔚蔚越越夔夔隆隆'
    '師师鞏巩厙厍聶聂晁晁勾勾敖敖融融冷冷訾訾辛辛闞阚那那簡简饒饶空空'
    '曾曾毋毋沙沙乜乜養养鞠鞠須须豐丰巢巢蒯蒯相相查查荊荆游游竺竺權权'
    '逯逯蓋盖益益桓桓俟俟祕秘楓枫擱搁淺浅約约蘭兰亭亭序序稻稻香香青青'
    '瓷瓷髮发歲岁燁烨煒炜繫系繭茧繡绣纏缠續续纖纤纜缆繪绘繩绳緊紧'
    '緒绪線线練练組组細细絕绝給给統统絲丝綜综維维綱纲網网綴缀綽绰綿绵'
    '緻致緬缅緯纬緝缉編编緩缓緞缎縣县縫缝縮缩縱纵縷缕總总績绩織织'
    '繕缮繚缭繞绕繼继繽缤繾缱纓缨纔才學学覺觉覽览觀观規规覓觅'
    '計计訂订認认討讨託托訛讹訝讶訟讼訣诀訥讷訪访設设許许訴诉診诊'
    '註注詆诋詐诈詔诏評评詛诅詠咏詢询試试詩诗詫诧詬诟詭诡詮诠詰诘'
    '該该詳详誄诔誅诛誆诳誇夸誌志誕诞誘诱語语誠诚誡诫誣诬誤误誦诵'
    '誨诲誰谁課课誹诽誼谊調调諂谄諄谆談谈請请諍诤諒谅論论諛谀諜谍'
    '諞谝諠喧諡谥諢诨諦谛諧谐諫谏諭谕諮咨諱讳諳谙諷讽諸诸諺谚諾诺'
    '謀谋謁谒謂谓謄誊謊谎謎谜謐谧謔谑謗谤謙谦講讲謝谢謠谣謨谟謫谪'
    '謬谬謳讴謹谨譁哗證证譏讥識识譙谯譚谭譜谱譟噪譬譬譭毁譯译議议'
    '譴谴護护譽誉讀读讃赞變变讎仇讒谗讓让讖谶讚赞讞谳'
)
_TRAD2SIMP = str.maketrans({_TRAD_PAIRS[i]: _TRAD_PAIRS[i + 1]
                            for i in range(0, len(_TRAD_PAIRS) - 1, 2)})

def _norm_text(v):
    """繁简归一 + 小写 + 去标点空格，用于精确匹配与去重。"""
    t = _clean_text(v).lower().translate(_TRAD2SIMP)
    return re.sub(r"[\s·・/\\\-—_()（）\[\]【】「」『』《》<>\"'“”‘’.,，。!！?？:：;；|]+", '', t)

def _name_core(v):
    """去掉歌名括号后缀（Live/钢琴版/原唱xx）后的核心名。"""
    t = _clean_text(v).lower().translate(_TRAD2SIMP)
    t = re.sub(r'[\(（\[【][^\)）\]】]*[\)）\]】]', '', t)
    return re.sub(r'[\s·・/\\\-—_]+', '', t).strip()

def _song_key(song_info):
    return (_name_core(getattr(song_info, 'song_name', '')),
            _norm_text(getattr(song_info, 'singers', '')))

_VERSION_WORDS = ('翻唱', '伴奏', 'cover', 'live', '现场', 'remix', 'dj',
                  '铃声', '串烧', '合集', '慢摇', '钢琴版', '钢琴曲',
                  '加速版', '慢速版', '剪辑版', '片段', '纯音乐', '女版',
                  '男版', '儿歌版', '抖音版', '游戏带', '口琴', '电音版',
                  '变速', '国语版', '粤语版', 'chunk', 'pop beat')

def _relevance_score(song_info, keyword, source):
    name_raw = _clean_text(getattr(song_info, 'song_name', ''))
    name = _norm_text(name_raw)
    core = _name_core(name_raw)
    singers = _norm_text(getattr(song_info, 'singers', ''))
    album = _norm_text(getattr(song_info, 'album', ''))
    kw_raw = keyword.strip().lower().translate(_TRAD2SIMP)
    kw = _norm_text(keyword)
    tokens = [t for t in (_norm_text(x) for x in re.split(r'[\s+]+', kw_raw)) if t]
    if not tokens:
        tokens = [kw] if kw else []
    score = SOURCE_RELIABILITY.get(source, 0)
    if kw in {'热门歌曲', '抖音热歌', '流行歌曲', '经典老歌', '怀旧金曲'} and core == kw:
        score -= 90
    name_hit = singer_hit = False
    for tok in tokens:
        if core == tok:
            score += 320; name_hit = True
        elif name == tok:
            score += 300; name_hit = True
        elif core.startswith(tok):
            score += 150; name_hit = True
        elif tok in core:
            score += 110; name_hit = True
        if singers == tok:
            score += 260; singer_hit = True
        elif tok in singers:
            score += 150; singer_hit = True
        elif tok in album:
            score += 25
    if name_hit and singer_hit:
        score += 260  # 歌名+歌手双精确，原唱版本排最前
    if len(tokens) > 1 and all(t in core or t in singers or t in album for t in tokens):
        score += 120
    if core and kw and core != kw and len(core) > len(kw):
        score -= min(40, (len(core) - len(kw)) * 2)
    if getattr(song_info, 'cover_url', None):
        score += 4
    _dur = _duration_sec(song_info)
    if _dur:
        if 150 <= _dur <= 360:
            score += 20
        elif _dur < 120:
            score -= 80
        elif _dur > 420:
            score -= 30
    hay = name + album + singers
    for w in _VERSION_WORDS:
        if w not in kw and w in hay:
            score -= 170
    if '+' in name_raw and '+' not in keyword:
        score -= 220  # 晴天+稻香 这类拼接串烧不是单曲原唱
    if source == 'FiveSingMusicClient' and '翻唱' not in kw:
        score -= 170  # 5sing 是翻唱源，未搜翻唱时原唱优先
    if any(w in singers for w in ('未知', '群星', '抖音', '网红')):
        score -= 60
    return score


def _verify_playable(entry, timeout=None):
    """上屏前逐首验证：解析直链 + 真拉音频（206、浏览器可解码格式、
    完整大小判试听、尾部可达）全过才显示，播不了的绝不进列表，
    也不靠播放失败自动切下一首掩盖。"""
    song = _resolve_track(entry, timeout=timeout or RESOLVE_TIMEOUT, fast=True)
    if _is_lazy(song):
        return False
    url = getattr(song, 'download_url', None)
    if url == 'mock://tone':
        return True
    # 直连解析时刚严格探活过（30 秒内）就不重复拉
    if time.time() - entry.get('verified_at', 0) < 30 and entry.get('fmt'):
        return not _is_preview(song, None)
    ok, total, fmt = _probe_audio(url, entry.get('headers'), entry.get('cookies'),
                                  deadline=time.time() + (timeout or RESOLVE_TIMEOUT))
    if not ok or _is_preview(song, total):
        return False
    song.ext = fmt or song.ext
    song.file_size = f"{total / 1048576:.2f} MB"
    entry['fmt'] = fmt
    entry['verified_at'] = time.time()
    return True

# ---------------------------------------------------------------------------
# in-memory registry: token -> resolved track (so play/download need no re-search)
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self._tracks = {}

    def add(self, song_info, source, headers=None, cookies=None):
        token = uuid.uuid4().hex[:16]
        if headers is None or cookies is None:
            client = MANAGER.client(source)
            if headers is None:
                headers = dict(getattr(client, 'default_download_headers', {}) or {})
                headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
            if cookies is None:
                cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
                cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            self._tracks[token] = {
                'song_info': song_info,
                'meta_song': song_info,
                'verified_at': 0,
                'source': source,
                'headers': headers,
                'cookies': cookies,
                'resolve_lock': threading.Lock(),
            }
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)


REGISTRY = TrackRegistry()


class _NullProgress:
    '''A no-op stand-in for rich.Progress so we can call musicdl's `_search`
    without rendering anything to a terminal.'''
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def _small_cover(url):
    """封面一律小图：列表只显示约 100px，大图是首页图片慢的主因。"""
    if not url or not url.startswith('http'):
        return url
    url = url.replace('/700/', '/300/').replace('R800x800', 'R300x300')
    if 'music.126.net' in url and 'param=' not in url:
        url += ('&' if '?' in url else '?') + 'param=200y200'
    return url


def _hd_cover(url):
    """v28 高清封面变换（实测：网易云 param=800y800→800x800、酷我 /500/
    →500x500、QQ R800x800→800x800、JOOX /500→500x500）。列表仍用小图
    cover_url 秒开，播放页用 cover_hd_url / /api/cover/<token>?hd=1。"""
    if not url or not url.startswith('http'):
        return url or ''
    if 'music.126.net' in url:
        url = re.sub(r'param=\d+y\d+', 'param=800y800', url)
        if 'param=' not in url:
            url += ('&' if '?' in url else '?') + 'param=800y800'
        return url
    if 'kuwo.cn' in url:
        return re.sub(r'/albumcover/\d+/', '/albumcover/500/', url)
    if 'y.gtimg.cn' in url:
        return re.sub(r'R\d+x\d+', 'R800x800', url)
    if 'joox.com' in url:
        return re.sub(r'/\d+$', '/500', url)
    return url


# v28 QQ 音乐公开搜索补封面/歌词（实测：搜「晴天 周杰伦」1.58s 首条原唱、
# 封面 R300/R500/R800 均 200、歌词接口 1388 字符同步歌词；QQ 播放 vkey
# 实测 purl 为空=会员墙，不用作播放源，只补元数据）。结果按歌名+歌手缓存，
# 失败保持原样不影响上屏。5sing 等无封面源靠它补齐（晴天基线 7/10）。
_QQ_CACHE = {}
_QQ_CACHE_LOCK = threading.Lock()

def _qq_lookup(song_name, singers, timeout=3.0):
    name = _clean_text(song_name).translate(_TRAD2SIMP)
    singer = re.split(r'[/、&]', _clean_text(singers))[0].strip()
    if not name:
        return None
    key = (name.lower(), singer.lower())
    with _QQ_CACHE_LOCK:
        hit = _QQ_CACHE.get(key)
    if hit is not None:
        return hit or None
    result = None
    try:
        r = _HTTP.get(SOURCE_CONFIG['qq_search_url'],
                      params={'w': f'{name} {singer}'.strip(), 'format': 'json',
                              'p': 1, 'n': 5, 'cr': 1, 'g_tk': 5381},
                      headers={'User-Agent': 'Mozilla/5.0',
                               'Referer': 'https://y.qq.com/'},
                      timeout=timeout, verify=False)
        lst = (((r.json().get('data') or {}).get('song') or {}).get('list')) or []
        best, best_score = None, -1
        for item in lst:
            iname = _clean_text(item.get('songname'))
            isingers = ' '.join(_clean_text(s_.get('name'))
                                 for s_ in item.get('singer') or [])
            score = 0
            if iname.lower() == name.lower():
                score += 100
            elif name.lower() in iname.lower():
                score += 40
            if singer and singer.lower() in isingers.lower():
                score += 50
            if item.get('albummid'):
                score += 5
            if score > best_score:
                best, best_score = item, score
        if best is not None and best_score >= 90:
            alb_mid = best.get('albummid') or ''
            result = {
                'songmid': best.get('songmid') or '',
                'cover_url': (f'https://y.gtimg.cn/music/photo_new/T002R300x300M000{alb_mid}.jpg'
                              if alb_mid else ''),
                'cover_hd_url': (f'https://y.gtimg.cn/music/photo_new/T002R800x800M000{alb_mid}.jpg'
                                 if alb_mid else ''),
            }
    except Exception:
        result = None
    with _QQ_CACHE_LOCK:
        if len(_QQ_CACHE) > 512:
            _QQ_CACHE.clear()
        _QQ_CACHE[key] = result or {}
    return result


def _fill_cover(song_info, timeout=0.4):
    """无封面曲目用 QQ 公开搜索补封面。v29: 超时压到 0.9s，
    补封面绝不堵首批上屏（旧版同步等 3s 是冷搜首首慢的主因之一）。"""
    if getattr(song_info, 'cover_url', None):
        return
    hit = _qq_lookup(getattr(song_info, 'song_name', ''),
                     getattr(song_info, 'singers', ''), timeout=timeout)
    if hit and hit.get('cover_url'):
        song_info.cover_url = hit['cover_url']
        song_info.cover_hd_url = hit['cover_hd_url']


# v28 歌词链：此前直连源（酷我/波点/网易云）解析不带歌词，/api/lyric
# 基本返回空。实测可用公开接口：网易云官方歌词（按 id，1471 字符）、
# QQ 歌词（按 songmid，1388 字符）、LRCLIB（lrclib.net 免费 API，
# 晴天/发如雪/夜曲/稻香/起风了 5/5 有同步歌词，0.44-0.71s）。
# 三路并行取最优（网易云>QQ>LRCLIB），按歌名+歌手缓存，失败返回空不报错。
_LYRIC_CACHE = {}
_LYRIC_CACHE_LOCK = threading.Lock()

def _lyric_netease(rid, timeout=3.0):
    r = _HTTP.get('https://music.163.com/api/song/lyric',
                  params={'id': rid, 'lv': 1, 'kv': 1, 'tv': -1},
                  headers={'User-Agent': 'Mozilla/5.0',
                           'Referer': 'https://music.163.com/'},
                  timeout=timeout, verify=False)
    return ((r.json().get('lrc') or {}).get('lyric') or '').strip()

def _lyric_match_score(song_name, singers, cand_name, cand_singers, duration_s=0, cand_duration=0):
    score = 0
    n, cn = _norm_text(song_name), _norm_text(cand_name)
    core, ccore = _name_core(song_name), _name_core(cand_name)
    if n and n == cn:
        score += 100
    elif core and core == ccore:
        score += 80
    elif core and (core in ccore or ccore in core):
        score += 35
    singer = _norm_text(re.split(r'[/、&]', _clean_text(singers))[0])
    csingers = _norm_text(cand_singers)
    if singer and singer in csingers:
        score += 60
    elif singer and csingers and (csingers in singer):
        score += 30
    try:
        if duration_s and cand_duration:
            diff = abs(float(duration_s) - float(cand_duration))
            score += 25 if diff <= 3 else 10 if diff <= 8 else -min(40, int(diff))
    except Exception:
        pass
    return score

def _lyric_netease_search(song_name, singers, duration_s=0, timeout=3.5):
    """非网易云源也按歌名+歌手搜网易云拿歌词（v34 覆盖兜底）。"""
    singer = re.split(r'[/、&]', _clean_text(singers))[0].strip()
    r = _HTTP.get('https://music.163.com/api/cloudsearch/pc',
                  params={'s': f'{_clean_text(song_name)} {singer}'.strip(),
                          'type': 1, 'limit': 10, 'offset': 0},
                  headers={'User-Agent': 'Mozilla/5.0',
                           'Referer': 'https://music.163.com/'},
                  timeout=timeout, verify=False)
    rows = ((r.json().get('result') or {}).get('songs') or []) if r.status_code == 200 else []
    best, best_score = None, -1
    for row in rows:
        artists = ' '.join(_clean_text(a.get('name')) for a in row.get('ar') or row.get('artists') or [])
        dur = (row.get('dt') or row.get('duration') or 0) / 1000.0
        score = _lyric_match_score(song_name, singers, row.get('name'), artists, duration_s, dur)
        if score > best_score:
            best, best_score = row, score
    if not best or best_score < 80 or not str(best.get('id') or '').isdigit():
        return ''
    return _lyric_netease(str(best['id']), timeout=timeout)

def _lyric_kuwo(song_name, singers, duration_s=0, rid_hint='', timeout=3.5):
    """酷我歌词：有 id 直取，没有按歌名+歌手搜酷我再取 lrclist 转 LRC。"""
    rid = str(rid_hint or '').removeprefix('MUSIC_')
    if not rid.isdigit():
        singer = re.split(r'[/、&]', _clean_text(singers))[0].strip()
        r = _HTTP.get('https://search.kuwo.cn/r.s', params={
            'client': 'kt', 'all': f'{_clean_text(song_name)} {singer}'.strip(),
            'pn': 0, 'rn': 10, 'uid': 794762570, 'ver': 'kwplayer_ar_9.2.2.1',
            'vipver': 1, 'show_copyright_off': 1, 'newver': 1, 'ft': 'music',
            'cluster': 0, 'strategy': 2012, 'encoding': 'utf8',
            'rformat': 'json', 'vermerge': 1, 'mobi': 1, 'issubtitle': 1},
            headers={'User-Agent': 'Mozilla/5.0'}, timeout=timeout, verify=False)
        best, best_score = None, -1
        for x in (r.json().get('abslist') or []) if r.status_code == 200 else []:
            score = _lyric_match_score(song_name, singers, x.get('NAME') or x.get('SONGNAME'),
                                       x.get('ARTIST'), duration_s, x.get('DURATION') or 0)
            if score > best_score:
                best, best_score = x, score
        if not best or best_score < 80:
            return ''
        rid = str(best.get('MUSICRID') or '').removeprefix('MUSIC_')
        if not rid.isdigit():
            return ''
    r = _HTTP.get('https://m.kuwo.cn/newh5/singles/songinfoandlrc',
                  params={'musicId': rid, 'httpsStatus': 1},
                  headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.kuwo.cn/'},
                  timeout=timeout, verify=False)
    rows = ((r.json().get('data') or {}).get('lrclist') or []) if r.status_code == 200 else []
    lines = []
    for row in rows:
        text = _clean_text(row.get('lineLyric'))
        if not text:
            continue
        try:
            t = float(row.get('time') or 0)
        except Exception:
            continue
        lines.append(f'[{int(t // 60):02d}:{t % 60:05.2f}]{text}')
    return '\n'.join(lines)

def _lyric_qq(song_name, singers, timeout=3.0):
    hit = _qq_lookup(song_name, singers, timeout=timeout)
    if not hit or not hit.get('songmid'):
        return ''
    r = _HTTP.get('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg',
                  params={'songmid': hit['songmid'], 'format': 'json',
                          'nobase64': 1, 'g_tk': 5381},
                  headers={'User-Agent': 'Mozilla/5.0',
                           'Referer': 'https://y.qq.com/'},
                  timeout=timeout, verify=False)
    return (r.json().get('lyric') or '').strip()

def _lyric_lrclib(song_name, singers, duration_s=0, timeout=3.0):
    singer = re.split(r'[/、&]', _clean_text(singers))[0].strip()
    r = _HTTP.get('https://lrclib.net/api/search',
                  params={'track_name': _clean_text(song_name),
                          'artist_name': singer},
                  headers={'User-Agent': 'musicdl-mobile v28 (personal use)'},
                  timeout=timeout, verify=False)
    rows = r.json() if r.status_code == 200 else []
    best, best_score = '', -1
    for row in rows if isinstance(rows, list) else []:
        synced = (row.get('syncedLyrics') or '').strip()
        plain = (row.get('plainLyrics') or '').strip()
        cand = synced if len(synced) >= 100 else plain
        if len(cand) < 100:
            continue
        score = len(cand) + (3000 if synced else 0)
        score += _lyric_match_score(song_name, singers, row.get('trackName'),
                                    row.get('artistName'), duration_s,
                                    row.get('duration') or 0) * 20
        if duration_s and row.get('duration'):
            diff = abs(float(row['duration']) - float(duration_s))
            score += 5000 if diff <= 3 else -int(diff) * 10
        if _clean_text(row.get('trackName')).lower() == _clean_text(song_name).lower():
            score += 2000
        if score > best_score:
            best, best_score = cand, score
    return best

def _safe_lyric(fn):
    try:
        return fn() or ''
    except Exception:
        return ''

def _fetch_lyric(entry, timeout=8.0):
    song = entry['song_info']
    existing = (getattr(song, 'lyric', '') or '').strip()
    if len(existing) > 50 and existing != 'NULL':
        return existing
    name = _clean_text(getattr(song, 'song_name', ''))
    singers = _clean_text(getattr(song, 'singers', ''))
    if not name:
        return ''
    key = (_name_core(name), _norm_text(singers))
    now = time.time()
    with _LYRIC_CACHE_LOCK:
        hit = _LYRIC_CACHE.get(key)
        if hit and hit[1] > now:
            if hit[0]:
                song.lyric = hit[0]
            return hit[0]
    results = {}
    def run(tag, fn):
        try:
            results[tag] = fn() or ''
        except Exception:
            results[tag] = ''
    dur = _duration_sec(song)
    sr = (getattr(song, 'raw_data', None) or {}).get('search') or {}
    rid = str(sr.get('id') or getattr(song, 'identifier', '') or '')
    threads = []
    if entry.get('source') == 'NeteaseMusicClient' and rid.isdigit():
        threads.append(threading.Thread(
            target=run, args=('netease', lambda: _lyric_netease(rid)), daemon=True))
    else:
        threads.append(threading.Thread(
            target=run, args=('netease', lambda: _lyric_netease_search(name, singers, dur)), daemon=True))
    kuwo_rid = rid if entry.get('source') == 'KuwoMusicClient' else ''
    threads.append(threading.Thread(
        target=run, args=('kuwo', lambda: _lyric_kuwo(name, singers, dur, kuwo_rid)), daemon=True))
    threads.append(threading.Thread(
        target=run, args=('qq', lambda: _lyric_qq(name, singers)), daemon=True))
    threads.append(threading.Thread(
        target=run, args=('lrclib', lambda: _lyric_lrclib(name, singers, dur)), daemon=True))
    for t in threads:
        t.start()
    deadline = time.time() + timeout
    for t in threads:
        t.join(max(0.1, deadline - time.time()))
    # 取最优：同步时间轴优先，行数/长度其次；纯文本歌词也保留兜底
    lyric, best_score = '', -1
    for tag in ('netease', 'kuwo', 'qq', 'lrclib'):
        cand = (results.get(tag) or '').strip()
        if len(cand) <= 50 or cand == 'NULL':
            continue
        stamps = cand.count('[')
        score = (100000 if stamps >= 5 else 0) + stamps * 100 + min(len(cand), 5000)
        if score > best_score:
            lyric, best_score = cand, score
    if not lyric:
        # 第二轮：去歌手 + 核心名/括号副标题变体（如張桂珍（窗外的桂花開）/Sus）
        variants = []
        core_name = re.sub(r'[\(（\[【][^\)）\]】]*[\)）\]】]', '', name).strip()
        for v in [core_name] + re.findall(r'[\(（]([^\)）]+)[\)）]', name):
            v = _clean_text(v).translate(_TRAD2SIMP)
            if v and v not in variants:
                variants.append(v)
        results2 = {}
        threads2 = []
        for v in variants[:2]:
            for tag, fn in (('netease', lambda v=v: _lyric_netease_search(v, '', dur)),
                            ('kuwo', lambda v=v: _lyric_kuwo(v, '', dur)),
                            ('qq', lambda v=v: _lyric_qq(v, ''))):
                threads2.append(threading.Thread(
                    target=lambda tag=tag, fn=fn: results2.__setitem__(
                        tag + str(len(results2)), (lambda: (fn() or ''))() if False else _safe_lyric(fn)),
                    daemon=True))
        for t in threads2:
            t.start()
        deadline = time.time() + timeout
        for t in threads2:
            t.join(max(0.1, deadline - time.time()))
        for cand in results2.values():
            cand = (cand or '').strip()
            if len(cand) <= 50 or cand == 'NULL':
                continue
            stamps = cand.count('[')
            score = (100000 if stamps >= 5 else 0) + stamps * 100 + min(len(cand), 5000)
            if score > best_score:
                lyric, best_score = cand, score
    with _LYRIC_CACHE_LOCK:
        if len(_LYRIC_CACHE) > 1024:
            _LYRIC_CACHE.clear()
        # 成功缓存7天，失败只缓存10分钟，避免一次失败永远没歌词
        _LYRIC_CACHE[key] = (lyric, now + (7 * 86400 if lyric else 600))
    if lyric:
        song.lyric = lyric
    return lyric

def _track_payload(song_info, token):
    '''Serialize a SongInfo into the minimal JSON the frontend needs.'''
    def s(v):
        return '' if v is None else str(v)
    ext = s(song_info.ext).lower().lstrip('.')
    cover = _small_cover(s(song_info.cover_url))
    cover_hd = s(getattr(song_info, 'cover_hd_url', '')) or _hd_cover(s(song_info.cover_url))
    return {
        'token': token,
        'source': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('short', s(song_info.source)),
        'source_label': SUPPORTED_SOURCES.get(s(song_info.source), {}).get('label', s(song_info.source)),
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': s(song_info.file_size),
        'duration': s(song_info.duration),
        'cover_url': cover,
        'cover_hd_url': cover_hd,
        'cover_api': f'/api/cover/{token}',
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
        'lazy': _is_lazy(song_info),
        'identifier': s(getattr(song_info, 'identifier', '')),
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
# 同关键词+同源组合短期缓存：二次搜索（首页分类来回切换很常见）秒出。
# 缓存的是已解析的 payload（含 token，REGISTRY 里仍可播放/下载）；
# TTL 默认 10 分钟，避免上游直链过期后还给用户。
_SEARCH_CACHE = {}
_SEARCH_CACHE_LOCK = threading.Lock()
_CACHE_FILE = os.path.join(HERE, '.search_cache.json')
# v29 缓存质量门：0 结果不缓存；单源/少源退化结果只给 45 秒短 TTL 且不落盘，
# 避免某次上游抖动把「网易云消失」的退化结果缓存半小时（v28 实测）。
DEGRADED_CACHE_TTL = 45
def _cache_quality(payloads, sources):
    """返回 (是否健康, 源分布 dict)。健康=条数>=10 且至少 3 个请求源有结果
    且单源占比<=80%（只请求 1 个源时放宽）。"""
    dist = {}
    for pl in payloads or []:
        dist[pl.get('source') or '?'] = dist.get(pl.get('source') or '?', 0) + 1
    if not payloads:
        return False, dist
    if len(sources or []) <= 1:
        return len(payloads) >= 3, dist
    healthy = (len(payloads) >= 10 and len(dist) >= 3
               and max(dist.values()) <= len(payloads) * 0.8)
    return healthy, dist
def _cache_entry(hit):
    ts, payloads = hit[0], hit[1]
    ttl = hit[2] if len(hit) > 2 else SEARCH_CACHE_TTL
    return ts, payloads, ttl
def _cache_persist():
    try:
        data = {}
        for (kw, srcs), _hit in list(_SEARCH_CACHE.items()):
            ts, payloads, ttl = _cache_entry(_hit)
            if ttl <= DEGRADED_CACHE_TTL:
                continue  # 退化缓存不落盘，重启后重新搜
            rows = []
            for pl in payloads:
                e = REGISTRY.get(pl.get('token'))
                if not e: continue
                song = e['song_info']
                rows.append({**pl, '_url': getattr(song, 'download_url', ''),
                             '_lyric': getattr(song, 'lyric', '') or '',
                             '_headers': e.get('headers') or {},
                             '_cookies': e.get('cookies') or {}})
            if rows: data[kw + '|' + ','.join(srcs)] = [ts, rows]
        tmp = _CACHE_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f: json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, _CACHE_FILE)
    except Exception as err:
        print(f'[cache] persist failed: {err}', file=sys.stderr, flush=True)
def _cache_restore():
    try:
        if not os.path.exists(_CACHE_FILE): return
        data = json.load(open(_CACHE_FILE, encoding='utf-8'))
        import types as _t
        for key, (ts, rows) in data.items():
            if time.time() - ts > SEARCH_CACHE_TTL: continue
            kw, _, srcs = key.partition('|')
            payloads = []
            for r in rows:
                url = r.pop('_url', ''); lyric = r.pop('_lyric', '')
                headers = r.pop('_headers', {}); cookies = r.pop('_cookies', {})
                if not url or url == LAZY_URL: continue
                import types as _tt
                if _is_preview(_tt.SimpleNamespace(duration=r.get('duration'), file_size=r.get('file_size')), None):
                    continue  # v32 缓存里的试听/短片段不恢复
                src = next((k for k, v in SUPPORTED_SOURCES.items() if v['short'] == r.get('source')), 'KuwoMusicClient')
                song = _t.SimpleNamespace(download_url=url, lyric=lyric, source=src,
                    song_name=r.get('song_name'), singers=r.get('singers'), album=r.get('album'),
                    ext=r.get('ext'), file_size=r.get('file_size'), duration=r.get('duration'),
                    cover_url=r.get('cover_url'), identifier=r.get('identifier'),
                    with_valid_download_url=True,
                    raw_data={'search': {'id': r.get('identifier'), 'songId': r.get('identifier'), 'MUSICRID': r.get('identifier')}},
                    default_download_headers={}, default_download_cookies={})
                r['token'] = REGISTRY.add(song, src, headers=headers, cookies=cookies)
                payloads.append(r)
            src_list = [x for x in srcs.split(',') if x]
            healthy, dist = _cache_quality(payloads, src_list)
            if payloads and healthy:
                _SEARCH_CACHE[(kw, tuple(src_list))] = (ts, payloads, SEARCH_CACHE_TTL)
            elif payloads:
                print(f'[cache] restore 跳过退化缓存 {kw}: {len(payloads)} 首 {dist}',
                      flush=True)
        print(f'[cache] restored {len(_SEARCH_CACHE)} queries', flush=True)
    except Exception as err:
        print(f'[cache] restore failed: {err}', file=sys.stderr, flush=True)


_REFRESHING=set()
_REFRESH_LOCK=threading.Lock()
def _cache_revalidate(keyword, sources, ts, payloads):
    if _ACTIVE_SEARCHES[0] > 0:
        return  # 用户搜索优先，后台刷新避让
    """后台探活+刷新: 不阻塞首屏。死链剔除; 缓存旧或存活太少则后台重搜替换。"""
    key=(keyword.strip().lower(),tuple(sources))
    with _REFRESH_LOCK:
        if key in _REFRESHING: return
        _REFRESHING.add(key)
    def work():
        try:
            alive={}
            def _probe(pl):
                e=REGISTRY.get(pl.get('token'))
                if not e:return
                url=getattr(e['song_info'],'download_url','')
                if url=='mock://tone':alive[pl['token']]=pl;return
                ok,total,_fmt=_probe_audio(url,e.get('headers'),e.get('cookies'))
                if ok and not _is_preview(e['song_info'],total):
                    alive[pl['token']]=pl
            ts_=[threading.Thread(target=_probe,args=(pl,),daemon=True) for pl in payloads]
            for t in ts_:t.start()
            for t in ts_:t.join(timeout=6)
            kept=[alive[pl['token']] for pl in payloads if pl.get('token') in alive]
            print(f'[cache] revalidate {keyword}: {len(kept)}/{len(payloads)} alive',flush=True)
            healthy_kept, _dist = _cache_quality(kept, list(sources))
            if healthy_kept and time.time()-ts<900:
                with _SEARCH_CACHE_LOCK:_SEARCH_CACHE[key]=(ts,kept,SEARCH_CACHE_TTL)
                return
            collected=[]
            for msg in _search_stream_live(keyword,list(sources),max_playable=32):
                if msg.startswith('event: result'):
                    try:
                        _p=json.loads(msg.split('data: ',1)[1])
                        if _p.get('playable'):collected.append(_p)
                    except Exception:pass
            if len(collected)>=5:
                _cache_put(keyword,list(sources),collected)
                print(f'[cache] refreshed {keyword}: {len(collected)} 首',flush=True)
            elif kept:
                _cache_put(keyword,list(sources),kept)  # 退化只短 TTL，不覆盖成长期缓存
        except Exception as err:
            print(f'[cache] revalidate {keyword} 失败: {err}',file=sys.stderr,flush=True)
        finally:
            with _REFRESH_LOCK:_REFRESHING.discard(key)
    threading.Thread(target=work,daemon=True).start()

def _probe_payloads(payloads):
    """并行严格探活一批缓存曲目，只返回此刻真能播的。"""
    alive = {}
    def _probe(pl):
        e = REGISTRY.get(pl.get('token'))
        if not e:
            return
        url = getattr(e['song_info'], 'download_url', '')
        if url == 'mock://tone':
            alive[pl['token']] = pl
            return
        ok, total, fmt = _probe_audio(url, e.get('headers'), e.get('cookies'))
        if ok and not _is_preview(e['song_info'], total):
            e['fmt'] = fmt
            e['verified_at'] = time.time()
            alive[pl['token']] = pl
    threads = [threading.Thread(target=_probe, args=(pl,), daemon=True)
               for pl in payloads]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=8)
    return [alive[pl['token']] for pl in payloads if pl.get('token') in alive]

def _interleave(payloads):
    """多源混排：按源轮转，避免缓存里某一源霸屏（如旧缓存周杰伦
    前 8 首全是 5sing）。同源内保持原相关性顺序。"""
    buckets = {}
    order = []
    for pl in payloads:
        src = pl.get('source_label') or pl.get('source') or ''
        if src not in buckets:
            buckets[src] = []
            order.append(src)
        buckets[src].append(pl)
    out = []
    while len(out) < len(payloads):
        for src in order:
            if buckets[src]:
                out.append(buckets[src].pop(0))
    return out


def _cache_get(keyword, sources):
    """缓存命中立即上屏（秒搜），探活/刷新全放后台不阻塞首批。
    直链若已过期，点播时 /api/stream 会用 identifier 重新解析，
    不会把死链直接喂给播放器。"""
    key = (keyword.strip().lower(), tuple(sources))
    with _SEARCH_CACHE_LOCK:
        hit = _SEARCH_CACHE.get(key)
        if not hit:
            return None
        ts, payloads, ttl = _cache_entry(hit)
        if time.time() - ts >= ttl or not payloads:
            _SEARCH_CACHE.pop(key, None)
            return None
    if time.time() - ts > (20 if ttl <= DEGRADED_CACHE_TTL else 180):
        _cache_revalidate(keyword, sources, ts, payloads)
    def _rescore(pl):
        import types as _t
        src = next((k for k, v in SUPPORTED_SOURCES.items()
                    if v['short'] == pl.get('source')), 'KuwoMusicClient')
        info = _t.SimpleNamespace(song_name=pl.get('song_name'),
                                  singers=pl.get('singers'),
                                  album=pl.get('album'),
                                  cover_url=pl.get('cover_url'),
                                  duration=pl.get('duration'))
        return _relevance_score(info, keyword, src)
    _seen_src = {}
    def _eff(pl):
        n = _seen_src.get(pl.get('source'), 0)
        _seen_src[pl.get('source')] = n + 1
        return _rescore(pl) - n * 12
    import types as _tt2
    payloads = [pl for pl in payloads if not _is_preview(
        _tt2.SimpleNamespace(duration=pl.get('duration'), file_size=pl.get('file_size')), None)]
    if not payloads:
        return None
    ranked = sorted(payloads, key=_eff, reverse=True)
    out = []
    for pl in ranked:
        pl = dict(pl)
        pl['score'] = _rescore(pl)
        pl['playable'] = True; pl['lazy'] = False; pl['pending'] = False
        pl['cover_url'] = _small_cover(pl.get('cover_url') or '')
        pl['cover_hd_url'] = pl.get('cover_hd_url') or _hd_cover(pl.get('cover_url') or '')
        if pl.get('token'):
            pl['cover_api'] = f"/api/cover/{pl['token']}"
        out.append(pl)
    return out


def _cache_put(keyword, sources, payloads):
    if not payloads:
        return False  # 0 结果绝不缓存
    healthy, dist = _cache_quality(payloads, sources)
    ttl = SEARCH_CACHE_TTL if healthy else DEGRADED_CACHE_TTL
    key = (keyword.strip().lower(), tuple(sources))
    with _SEARCH_CACHE_LOCK:
        # 已有健康缓存时，退化结果不覆盖它
        old = _SEARCH_CACHE.get(key)
        if old and not healthy:
            _ots, _op, _ottl = _cache_entry(old)
            if _ottl > DEGRADED_CACHE_TTL and time.time() - _ots < _ottl:
                print(f'[cache] {keyword} 退化结果 {dist} 不覆盖健康缓存', flush=True)
                return False
        if len(_SEARCH_CACHE) > 64:
            oldest = min(_SEARCH_CACHE, key=lambda k: _SEARCH_CACHE[k][0])
            _SEARCH_CACHE.pop(oldest, None)
        _SEARCH_CACHE[key] = (time.time(), payloads, ttl)
    print(f'[cache] put {keyword}: {len(payloads)} 首 {dist} '
          f'{"健康" if healthy else "退化短TTL"}', flush=True)
    if healthy:
        threading.Thread(target=_cache_persist, daemon=True).start()
    return healthy


def search_stream(keyword, sources):
    '''Generator yielding SSE messages. Every source runs concurrently; each
    resolved track is pushed the moment musicdl appends it to its result list.'''
    if MOCK_MODE:
        yield from _mock_search_stream(keyword, sources)
        return
    valid_sources = [s for s in SOURCE_ORDER if s in sources]
    cached = _cache_get(keyword, valid_sources)
    if cached is not None:
        for source in valid_sources:
            yield (f'event: source_start\ndata: '
                   f'{json.dumps({"source": source, "label": SUPPORTED_SOURCES[source]["label"]}, ensure_ascii=False)}\n\n')
        for payload in cached:
            yield f'event: result\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n'
        for source in valid_sources:
            n = sum(1 for p in cached
                    if p.get('source') == SUPPORTED_SOURCES[source]['short'])
            yield (f'event: source_done\ndata: '
                   f'{json.dumps({"source": source, "count": n, "timed_out": False, "cached": True}, ensure_ascii=False)}\n\n')
        yield f'event: done\ndata: {{"count": {len(cached)}}}\n\n'
        return
    collected = []
    _ACTIVE_SEARCHES[0] += 1
    try:
        yield from _search_stream_counted(keyword, sources, collected)
    finally:
        _ACTIVE_SEARCHES[0] -= 1
        _cache_put(keyword, valid_sources, collected)


def _search_stream_counted(keyword, sources, collected):
    for msg in _search_stream_live(keyword, sources):
        if msg.startswith('event: result'):
            try:
                _p = json.loads(msg.split('data: ', 1)[1])
                if _p.get('playable'):
                    collected.append(_p)
                    # v36 增量缓存：攒够一批就写入，重复搜秒出，不等整条流结束
                    if len(collected) in (15, 30, 60, 120):
                        _cache_put(keyword, [s for s in SOURCE_ORDER if s in sources], list(collected))
            except Exception:
                pass
        yield msg


_RECOMMEND_KEYWORDS = {'热门歌曲', '抖音热歌', '流行歌曲', '经典老歌', '怀旧金曲'}

def _search_queries(keyword):
    """推荐类关键词多路合并扩量（首页推荐更全）；普通搜索靠每源
    100 条分页拉满歌手热门/歌曲版本，扩词实测只会带来重复和污染。"""
    kw = keyword.strip()
    if kw in _RECOMMEND_KEYWORDS:
        queries = [kw]
        for extra in ('抖音热歌', '流行歌曲', '经典老歌', '怀旧金曲'):
            if extra not in queries:
                queries.append(extra)
        return queries[:4]
    return [kw]

def _fast_song(source, name, singers, album, cover, dur, ident, raw):
    import types as _t
    return _t.SimpleNamespace(
        download_url=LAZY_URL, source=source, song_name=name, singers=singers,
        album=album, ext='', file_size='', identifier=ident, duration_s=dur or None,
        duration=_fmt_duration(dur) if dur else '', lyric=None,
        cover_url=cover or None, raw_data={'search': raw},
        with_valid_download_url=False, default_download_headers={},
        default_download_cookies={})

def _fast_metadata(keyword, collect):
    """v32 快速元数据通道（洛雪式直连）：酷我搜索 API + GD JOOX 搜索，
    不等 musicdl 各源慢搜索（线上实测各源元数据超时 0 条、首事件 5 秒）。
    只喂元数据，播放仍走严格验真，试听不上屏。"""
    def kuwo():
        try:
            r = _HTTP.get('https://search.kuwo.cn/r.s', params={
                'client': 'kt', 'all': keyword, 'pn': 0, 'rn': 50,
                'uid': 794762570, 'ver': 'kwplayer_ar_9.2.2.1', 'vipver': 1,
                'show_copyright_off': 1, 'newver': 1, 'ft': 'music',
                'cluster': 0, 'strategy': 2012, 'encoding': 'utf8',
                'rformat': 'json', 'vermerge': 1, 'mobi': 1, 'issubtitle': 1},
                headers={'User-Agent': 'Mozilla/5.0'}, timeout=(1.5, 3), verify=False)
            for x in (r.json().get('abslist') or []):
                rid = str(x.get('MUSICRID') or '').removeprefix('MUSIC_')
                name = _clean_text(x.get('NAME') or x.get('SONGNAME'))
                if not rid.isdigit() or not name:
                    continue
                dur = int(float(x.get('DURATION') or 0))
                if dur and dur < 60:
                    continue
                pic = str(x.get('MVPIC') or '')
                cover = ('https://img4.kuwo.cn/star/albumcover/300/' + pic.lstrip('/')) if pic else ''
                song = _fast_song('KuwoMusicClient', name,
                    _clean_text(x.get('ARTIST')), _clean_text(x.get('ALBUM')),
                    cover, dur, rid, {'MUSICRID': 'MUSIC_' + rid, 'id': rid})
                token = REGISTRY.add(song, 'KuwoMusicClient', headers={}, cookies={})
                collect(token, _track_payload(song, token),
                        _relevance_score(song, keyword, 'KuwoMusicClient') + 15,
                        'KuwoMusicClient')
        except Exception as err:
            print(f'[fast] kuwo {keyword} 失败 {type(err).__name__}', file=sys.stderr, flush=True)
    def joox():
        if time.time() < _GD_COOLDOWN_UNTIL[0]:
            return
        try:
            r = _HTTP.get('https://music-api.gdstudio.xyz/api.php', params={
                'types': 'search', 'source': 'joox', 'name': keyword,
                'count': 30, 'pages': 1},
                headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.gdstudio.xyz/'},
                timeout=(1.5, 3), verify=False)
            if r.status_code == 429:
                _GD_COOLDOWN_UNTIL[0] = time.time() + 300
                return
            for x in (r.json() or []):
                if not isinstance(x, dict):
                    continue
                rid = str(x.get('id') or '')
                name = _clean_text(x.get('name'))
                if not rid or not name:
                    continue
                artists = x.get('artist') or []
                singers = ' / '.join(_clean_text(a) for a in artists) if isinstance(artists, list) else _clean_text(artists)
                song = _fast_song('JooxMusicClient', name, singers,
                    _clean_text(x.get('album')), '', 0, rid, {'id': rid})
                token = REGISTRY.add(song, 'JooxMusicClient', headers={}, cookies={})
                collect(token, _track_payload(song, token),
                        _relevance_score(song, keyword, 'JooxMusicClient') - 20,
                        'JooxMusicClient')
        except Exception as err:
            print(f'[fast] joox {keyword} 失败 {type(err).__name__}', file=sys.stderr, flush=True)
    def gd_netease():
        if time.time() < _GD_COOLDOWN_UNTIL[0]:
            return
        try:
            r = _HTTP.get('https://music-api.gdstudio.xyz/api.php', params={
                'types': 'search', 'source': 'netease', 'name': keyword,
                'count': 30, 'pages': 1},
                headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.gdstudio.xyz/'},
                timeout=(1.5, 3), verify=False)
            if r.status_code == 429:
                _GD_COOLDOWN_UNTIL[0] = time.time() + 300
                return
            for x in (r.json() or []):
                if not isinstance(x, dict):
                    continue
                rid = str(x.get('id') or '')
                name = _clean_text(x.get('name'))
                if not rid or not name:
                    continue
                artists = x.get('artist') or []
                singers = ' / '.join(_clean_text(a) for a in artists) if isinstance(artists, list) else _clean_text(artists)
                song = _fast_song('NeteaseMusicClient', name, singers,
                    _clean_text(x.get('album')), '', 0, rid, {'id': rid})
                token = REGISTRY.add(song, 'NeteaseMusicClient', headers={}, cookies={})
                collect(token, _track_payload(song, token),
                        _relevance_score(song, keyword, 'NeteaseMusicClient') + 10,
                        'NeteaseMusicClient')
        except Exception as err:
            print(f'[fast] gd-netease {keyword} 失败 {type(err).__name__}', file=sys.stderr, flush=True)
    threading.Thread(target=kuwo, daemon=True).start()
    threading.Thread(target=joox, daemon=True).start()
    threading.Thread(target=gd_netease, daemon=True).start()



# ---------------------------------------------------------------------------
# v39 选源搜索：先选源再搜，单源元数据秒显全部（像主流软件），
# 不再上屏前逐首验证（那是慢/显示不全/后端被压挂的主因）；
# 点开时才解析完整版，解析失败自动跨源找同名同歌手完整版兜底。
# ---------------------------------------------------------------------------
_SOURCE_ALIASES = {
    'netease': 'NeteaseMusicClient', 'wy': 'NeteaseMusicClient',
    'qq': 'QQMusicClient', 'tx': 'QQMusicClient',
    'kuwo': 'KuwoMusicClient', 'kw': 'KuwoMusicClient',
    'joox': 'JooxMusicClient',
    'bodian': 'BodianMusicClient',
    'fivesing': 'FiveSingMusicClient', 'kugou': 'KugouMusicClient', 'kg': 'KugouMusicClient',
}
_SOURCE_META_CACHE = {}

def _meta_kuwo(keyword, limit=100):
    r = _HTTP.get('https://search.kuwo.cn/r.s', params={
        'client': 'kt', 'all': keyword, 'pn': 0, 'rn': limit,
        'uid': 794762570, 'ver': 'kwplayer_ar_9.2.2.1', 'vipver': 1,
        'show_copyright_off': 1, 'newver': 1, 'ft': 'music', 'cluster': 0,
        'strategy': 2012, 'encoding': 'utf8', 'rformat': 'json',
        'vermerge': 1, 'mobi': 1, 'issubtitle': 1},
        headers={'User-Agent': 'Mozilla/5.0'}, timeout=(1.5, 3.5), verify=False)
    out = []
    for x in (r.json().get('abslist') or []):
        rid = str(x.get('MUSICRID') or '').removeprefix('MUSIC_')
        name = _clean_text(x.get('NAME') or x.get('SONGNAME'))
        if not rid.isdigit() or not name:
            continue
        dur = int(float(x.get('DURATION') or 0))
        pic = str(x.get('MVPIC') or '')
        cover = ('https://img4.kuwo.cn/star/albumcover/300/' + pic.lstrip('/')) if pic else ''
        out.append(_fast_song('KuwoMusicClient', name, _clean_text(x.get('ARTIST')),
                              _clean_text(x.get('ALBUM')), cover, dur, rid,
                              {'MUSICRID': 'MUSIC_' + rid, 'id': rid}))
    return out

def _meta_gd(keyword, gd_source, client_source, pages=2, count=50):
    out, seen = [], set()
    def page(pg):
        try:
            r = _HTTP.get('https://music-api.gdstudio.xyz/api.php', params={
                'types': 'search', 'source': gd_source, 'name': keyword,
                'count': count, 'pages': pg},
                headers={'User-Agent': 'Mozilla/5.0',
                         'Referer': 'https://music.gdstudio.xyz/'},
                timeout=(1.5, 3.5), verify=False)
            if r.status_code == 429:
                _GD_COOLDOWN_UNTIL[0] = time.time() + 300
                return []
            rows = []
            for x in (r.json() or []):
                if not isinstance(x, dict):
                    continue
                rid = str(x.get('id') or '')
                name = _clean_text(x.get('name'))
                if not rid or not name:
                    continue
                artists = x.get('artist') or []
                singers = ' / '.join(_clean_text(a) for a in artists) \
                    if isinstance(artists, list) else _clean_text(artists)
                rows.append(_fast_song(client_source, name, singers,
                                       _clean_text(x.get('album')), '', 0, rid,
                                       {'id': rid}))
            return rows
        except Exception:
            return []
    results = {}
    ts = [threading.Thread(target=lambda pg=pg: results.__setitem__(pg, page(pg)),
                           daemon=True) for pg in range(1, pages + 1)]
    for t in ts: t.start()
    for t in ts: t.join(8)
    for pg in sorted(results):
        for song in results[pg]:
            if song.identifier not in seen:
                seen.add(song.identifier); out.append(song)
    return out


def _qq_smartbox_rows(keyword):
    """QQ 主搜索 500 时的 smartbox 兜底：条数少、无时长专辑，但 mid/歌名/歌手齐。"""
    try:
        r = _HTTP.get(SOURCE_CONFIG['qq_smartbox_url'],
            params={'key': keyword, 'format': 'json'},
            headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/'},
            timeout=(1.5, 3.5), verify=False)
        items = (((r.json().get('data') or {}).get('song') or {}).get('itemlist')) or []
        rows = []
        for x in items:
            mid = str(x.get('mid') or ''); name = _clean_text(x.get('name'))
            if not mid or not name:
                continue
            rows.append({'mid': mid, 'name': name,
                         'singer': _clean_text(x.get('singer')),
                         'album': '', 'cover': '', 'duration': 0})
        return rows
    except Exception:
        return []

def _qq_search_rows(keyword, page=1, n=50):
    """后台代理 QQ 搜索：主接口优先，空/500 自动 smartbox。以后换接口只改后台。"""
    try:
        r = _HTTP.get(SOURCE_CONFIG['qq_search_url'],
            params={'w': keyword, 'p': page, 'n': n, 'format': 'json',
                    'cr': 1, 'g_tk': 5381},
            headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/'},
            timeout=(1.5, 3.5), verify=False)
        rows = []
        for x in (((r.json().get('data') or {}).get('song') or {}).get('list') or []):
            mid = str(x.get('songmid') or ''); name = _clean_text(x.get('songname'))
            if not mid or not name:
                continue
            albummid = str(x.get('albummid') or '')
            rows.append({'mid': mid, 'name': name,
                'singer': ' / '.join(_clean_text(a.get('name')) for a in (x.get('singer') or [])),
                'album': _clean_text(x.get('albumname')),
                'cover': (f'https://y.gtimg.cn/music/photo_new/T002R300x300M000{albummid}.jpg'
                          if albummid else ''),
                'duration': int(x.get('interval') or 0)})
        if rows:
            return rows, 'client_search_cp'
    except Exception:
        pass
    return _qq_smartbox_rows(keyword), 'smartbox'

def _meta_qq(keyword, pages=1):
    out, seen = [], set()
    def page(pg):
        try:
            r = _HTTP.get(SOURCE_CONFIG['qq_search_url'],
                params={'w': keyword, 'p': pg, 'n': 50, 'format': 'json',
                        'cr': 1, 'g_tk': 5381},
                headers={'User-Agent': 'Mozilla/5.0',
                         'Referer': 'https://y.qq.com/'},
                timeout=(1.5, 3.5), verify=False)
            rows = []
            for x in (((r.json().get('data') or {}).get('song') or {}).get('list') or []):
                mid = str(x.get('songmid') or '')
                name = _clean_text(x.get('songname'))
                if not mid or not name:
                    continue
                singers = ' / '.join(_clean_text(a.get('name'))
                                     for a in (x.get('singer') or []))
                albummid = str(x.get('albummid') or '')
                cover = (f'https://y.gtimg.cn/music/photo_new/T002R300x300M000{albummid}.jpg'
                         if albummid else '')
                dur = int(x.get('interval') or 0)
                song = _fast_song('QQMusicClient', name, singers,
                                  _clean_text(x.get('albumname')), cover, dur, mid,
                                  {'songmid': mid, 'id': mid, 'strMediaMid': x.get('strMediaMid')})
                rows.append(song)
            return rows
        except Exception:
            return []
    results = {}
    ts = [threading.Thread(target=lambda pg=pg: results.__setitem__(pg, page(pg)),
                           daemon=True) for pg in range(1, pages + 1)]
    for t in ts: t.start()
    for t in ts: t.join(8)
    for pg in sorted(results):
        for song in results[pg]:
            if song.identifier not in seen:
                seen.add(song.identifier); out.append(song)
    if not out:
        for row in _qq_smartbox_rows(keyword):
            out.append(_fast_song('QQMusicClient', row['name'], row['singer'],
                                  '', '', 0, row['mid'],
                                  {'songmid': row['mid'], 'id': row['mid']}))
    return out

def _meta_netease_direct(keyword, limit=50):
    r = _HTTP.post('https://music.163.com/api/cloudsearch/pc',
        data={'s': keyword, 'type': 1, 'limit': limit, 'offset': 0},
        headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com/'},
        timeout=(1.5, 3.5), verify=False)
    out = []
    for x in ((r.json().get('result') or {}).get('songs') or []):
        rid = str(x.get('id') or ''); name = _clean_text(x.get('name'))
        if not rid or not name: continue
        singers = ' / '.join(_clean_text(a.get('name')) for a in (x.get('ar') or []))
        al = x.get('al') or {}
        out.append(_fast_song('NeteaseMusicClient', name, singers,
            _clean_text(al.get('name')), str(al.get('picUrl') or ''),
            int((x.get('dt') or 0) / 1000), rid, {'id': rid}))
    return out

def _meta_netease_race(keyword):
    """GD vs 网易云直连竞速，谁先返回用谁（本地 GD 1.07s / 直连 2.06s，线上互为兜底）。"""
    result = {}
    def run(name, fn):
        try:
            rows = fn(keyword)
            if rows and 'rows' not in result: result['rows'] = rows
        except Exception: pass
    ts = [threading.Thread(target=run, args=('gd', lambda k: _meta_gd(k, 'netease', 'NeteaseMusicClient', pages=1, count=50)), daemon=True),
          threading.Thread(target=run, args=('direct', _meta_netease_direct), daemon=True)]
    for t in ts: t.start()
    deadline = time.time() + 4
    while time.time() < deadline and 'rows' not in result and any(t.is_alive() for t in ts):
        time.sleep(0.02)
    return result.get('rows') or []

def _meta_kugou(keyword, limit=50):
    r = _HTTP.get('https://mobilecdn.kugou.com/api/v3/search/song',
        params={'format': 'json', 'keyword': keyword, 'page': 1,
                'pagesize': limit, 'showtype': 1},
        headers={'User-Agent': 'Mozilla/5.0'}, timeout=(1.5, 3.5), verify=False)
    out = []
    for x in ((r.json().get('data') or {}).get('info') or []):
        h = str(x.get('hash') or ''); name = _clean_text(x.get('songname'))
        if not h or not name: continue
        cover = str(x.get('imgurl') or '').replace('{size}', '300')
        out.append(_fast_song('KugouMusicClient', name, _clean_text(x.get('singername')),
            _clean_text(x.get('album_name')), cover, int(x.get('duration') or 0), h,
            {'hash': h, 'id': h, 'album_id': x.get('album_id')}))
    return out

def _source_metadata(keyword, source):
    if source == 'KuwoMusicClient':
        return _meta_kuwo(keyword)
    if source == 'NeteaseMusicClient':
        return _meta_netease_race(keyword)
    if source == 'JooxMusicClient':
        return _meta_gd(keyword, 'joox', source, pages=1, count=50)
    if source == 'QQMusicClient':
        return _meta_qq(keyword)
    if source == 'KugouMusicClient':
        return _meta_kugou(keyword)
    return []


_PRERESOLVE_SEM = threading.Semaphore(3)
def _preresolve_top(payloads, n=4):
    """v42 搜索上屏后后台预解析前几首（限并发4），点开直接拉流秒播；
    已解析的跳过。只解析不拉整首，不压后端。"""
    for payload in list(payloads)[:n]:
        token = payload.get('token')
        if not token:
            continue
        def _work(tok=token):
            if not _PRERESOLVE_SEM.acquire(timeout=6):
                return
            try:
                entry = REGISTRY.get(tok)
                if entry and _is_lazy(entry['song_info']):
                    _resolve_track(entry, timeout=3.0)
            except Exception:
                pass
            finally:
                _PRERESOLVE_SEM.release()
        threading.Thread(target=_work, daemon=True).start()

def _search_stream_source(keyword, source):
    """单源秒显：元数据一次拉满直接上屏，点开再解析完整版。"""
    label = SUPPORTED_SOURCES[source]['label']
    yield (f'event: source_start\ndata: '
           f'{json.dumps({"source": source, "label": label}, ensure_ascii=False)}\n\n')
    key = (keyword.strip().lower(), source)
    hit = _SOURCE_META_CACHE.get(key)
    if hit and time.time() - hit[0] < 21600:
        payloads = hit[1]
    else:
        songs = []
        try:
            songs = _source_metadata(keyword, source)
        except Exception as err:
            print(f'[source-search] {source} {keyword} 失败 {type(err).__name__}',
                  file=sys.stderr, flush=True)
        payloads = []
        seen = set()
        for i, song in enumerate(songs):
            dedup = (str(song.identifier), _clean_text(song.song_name).lower())
            if dedup in seen:
                continue
            seen.add(dedup)
            if _is_junk(song, keyword):
                continue
            token = REGISTRY.add(song, source, headers={}, cookies={})
            payload = _track_payload(song, token)
            payload['playable'] = True   # 点开解析完整版，失败跨源兜底
            payload['pending'] = True
            payload['lazy'] = False
            payload['ext'] = payload.get('ext') or 'mp3'
            payload['score'] = _relevance_score(song, keyword, source) - min(i, 80)
            payloads.append(payload)
        payloads.sort(key=lambda p: -p.get('score', 0))
        if payloads:
            if len(_SOURCE_META_CACHE) > 64:
                _SOURCE_META_CACHE.clear()
            _SOURCE_META_CACHE[key] = (time.time(), payloads)
    _preresolve_top(payloads)
    for payload in payloads:
        yield f'event: result\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n'
    yield (f'event: source_done\ndata: '
           f'{json.dumps({"source": source, "count": len(payloads), "timed_out": False}, ensure_ascii=False)}\n\n')
    yield f'event: done\ndata: {{"count": {len(payloads)}}}\n\n'

_ALL_META_CACHE = {}
_ALL_SOURCES = [('KuwoMusicClient', 15), ('NeteaseMusicClient', 10),
                ('JooxMusicClient', 0), ('QQMusicClient', -5),
                ('KugouMusicClient', -10)]

def _search_stream_all(keyword):
    """v41 综合秒搜：五源并行拉元数据，谁先回来谁先上屏，合并去重；
    不上屏前逐首验证（旧综合模式慢/压挂后端的主因），点开解析完整版、
    失败跨源兜底。结果缓存 6 小时，重复搜秒出。"""
    for source, _bonus in _ALL_SOURCES:
        yield (f'event: source_start\ndata: '
               f'{json.dumps({"source": source, "label": SUPPORTED_SOURCES[source]["label"]}, ensure_ascii=False)}\n\n')
    key = keyword.strip().lower()
    hit = _ALL_META_CACHE.get(key)
    if hit and time.time() - hit[0] < 21600:
        _preresolve_top(hit[1])
        for payload in hit[1]:
            yield f'event: result\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n'
        yield f'event: done\ndata: {{"count": {len(hit[1])}}}\n\n'
        return
    import queue as _queue
    batches = _queue.Queue()
    def worker(source, bonus):
        try:
            songs = _source_metadata(keyword, source)
        except Exception as err:
            print(f'[all-search] {source} {keyword} 失败 {type(err).__name__}',
                  file=sys.stderr, flush=True)
            songs = []
        batches.put((source, bonus, songs))
    for source, bonus in _ALL_SOURCES:
        threading.Thread(target=worker, args=(source, bonus), daemon=True).start()
    seen, payloads, done_sources = set(), [], 0
    consensus = {}
    deadline = time.time() + 2.4  # 等齐五源算跨源共识，原唱多源共同出现排前
    while done_sources < len(_ALL_SOURCES):
        remain = deadline - time.time()
        if remain <= 0:
            break
        try:
            source, bonus, songs = batches.get(timeout=min(remain, 2))
        except _queue.Empty:
            yield ': heartbeat\n\n'
            continue
        done_sources += 1
        batch = []
        for i, song in enumerate(songs):
            ck = (_name_core(song.song_name), _norm_text(song.singers))
            consensus.setdefault(ck, set()).add(source)
            dedup = (_norm_text(song.song_name), _norm_text(song.singers))
            if dedup in seen or _is_junk(song, keyword):
                continue
            seen.add(dedup)
            token = REGISTRY.add(song, source, headers={}, cookies={})
            payload = _track_payload(song, token)
            payload['playable'] = True
            payload['pending'] = True
            payload['lazy'] = False
            payload['ext'] = payload.get('ext') or 'mp3'
            score = _relevance_score(song, keyword, source) + bonus - min(i, 30)
            if _name_core(song.song_name) == _norm_text(keyword):
                score += 120  # 综合模式歌名全等优先，原唱不被翻唱埋掉
            elif _norm_text(song.singers) == _norm_text(keyword):
                score -= 200  # 歌手恰好同名（如歌手叫晴天）不是要找的歌
            payload['score'] = score
            payload['_ck'] = ck
            batch.append(payload)
        payloads.extend(batch)
        yield (f'event: source_done\ndata: '
               f'{json.dumps({"source": source, "count": len(batch), "timed_out": False}, ensure_ascii=False)}\n\n')
    for payload in payloads:
        payload['score'] += 70 * (len(consensus.get(payload.pop('_ck'), ())) - 1)
    payloads.sort(key=lambda p: -p.get('score', 0))
    _preresolve_top(payloads)
    for payload in payloads:
        yield f'event: result\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n'
    if payloads:
        if len(_ALL_META_CACHE) > 64:
            _ALL_META_CACHE.clear()
        _ALL_META_CACHE[key] = (time.time(), payloads)
    yield f'event: done\ndata: {{"count": {len(payloads)}}}\n\n'

def _cross_source_fallback(entry):
    """点开解析失败时，跨源找同名+同歌手完整版顶替，保证能播。"""
    meta = entry.get('meta_song') or entry.get('song_info')
    name = _clean_text(getattr(meta, 'song_name', ''))
    singers = _clean_text(getattr(meta, 'singers', ''))
    if not name:
        return False
    keyword = f'{_name_core(name)} {singers}'.strip()
    cands = []
    def grab(fn, src):
        try:
            for song in fn(keyword):
                if _name_core(song.song_name) != _name_core(name):
                    continue
                if singers and _norm_text(singers) not in _norm_text(song.singers) \
                        and _norm_text(song.singers) not in _norm_text(singers):
                    continue
                cands.append((src, song))
        except Exception:
            pass
    ts = [threading.Thread(target=grab, args=(_meta_kuwo, 'KuwoMusicClient'), daemon=True),
          threading.Thread(target=grab, args=(lambda k: _meta_gd(k, 'netease', 'NeteaseMusicClient', pages=1, count=30), 'NeteaseMusicClient'), daemon=True),
          threading.Thread(target=grab, args=(lambda k: _meta_gd(k, 'joox', 'JooxMusicClient', pages=1, count=30), 'JooxMusicClient'), daemon=True)]
    for t in ts: t.start()
    for t in ts: t.join(2.5)
    # 酷我优先（解析最稳），逐个严格验证完整版
    order = {'KuwoMusicClient': 0, 'NeteaseMusicClient': 1, 'JooxMusicClient': 2}
    cands.sort(key=lambda c: order.get(c[0], 9))
    # v42 兜底候选并行验真竞速（旧版串行最多 6x3.5s，缓冲主因之一）
    uniq, seen_c = [], set()
    for src, song in cands:
        k = (src, str(song.identifier))
        if k in seen_c: continue
        seen_c.add(k)
        if src == entry.get('source') and str(song.identifier) == str(getattr(meta, 'identifier', '')):
            continue
        uniq.append((src, song))
    result = {}
    def _try(src, song):
        tmp = {'song_info': song, 'meta_song': song, 'source': src,
               'headers': {}, 'cookies': {}, 'resolve_lock': threading.Lock(),
               'verified_at': 0}
        try:
            if _verify_playable(tmp, timeout=2.6) and 'tmp' not in result:
                result['tmp'] = tmp; result['src'] = src; result['song'] = song
        except Exception:
            pass
    ts = [threading.Thread(target=_try, args=c, daemon=True) for c in uniq[:4]]
    for t in ts: t.start()
    deadline = time.time() + 2.8
    while time.time() < deadline and 'tmp' not in result and any(t.is_alive() for t in ts):
        time.sleep(0.02)
    if 'tmp' in result:
        tmp = result['tmp']
        entry['song_info'] = tmp['song_info']
        entry['meta_song'] = result['song']
        entry['source'] = result['src']
        entry['headers'] = tmp.get('headers') or {}
        entry['cookies'] = tmp.get('cookies') or {}
        entry['fmt'] = tmp.get('fmt')
        entry['verified_at'] = tmp.get('verified_at', time.time())
        print(f"[fallback] {name} 跨源兜底成功 -> {result['src']}", flush=True)
        return True
    return False

def _search_stream_live(keyword, sources, max_playable=None):
    """v27 流水线：元数据各源并行（带超时）-> 分车道并行验证 -> 流式上屏。
    - 直连源（酷我/波点/网易云）快车道 10 线程，JOOX/5sing 慢车道 3 线程，
      慢源解析再久也不堵首批（旧版共用 12 线程，慢源一首占 7 秒）。
    - 选歌时按已上屏条数对同源扣分，多源混排、单源不霸屏。
    - 只上屏严格验证可播完整版；整体 40 秒封顶，不再等 90 秒。"""
    out = queue.Queue()
    seen_identifiers, triple_counts, key_counts = set(), {}, {}
    seen_lock = threading.Lock()
    pending = []  # dicts: score/seq/token/payload/source
    cond = threading.Condition()
    state = {'sources_done': 0, 'active_verify': 0, 'seq': 0,
             'verified': 0, 'filtered': 0, 'finished': False,
             'emitted_keys': set(), 'inflight_keys': set(), 'emitted_by_source': {},
             'attempts_by_source': {}}
    valid = [s for s in SOURCE_ORDER if s in sources]
    queries = _search_queries(keyword)
    if len(queries) > 1:
        valid = [s for s in valid if s in DIRECT_SOURCES] or valid
    total_sources = len(valid) * len(queries)
    cap = max_playable or VERIFY_MAX_PLAYABLE
    started = time.time()
    if not valid:
        yield 'event: done\ndata: {"count": 0}\n\n'
        return

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def collect(token, payload, score, source=None):
        if not state.get('first_meta_logged'):
            state['first_meta_logged'] = True
            print(f'[search] {keyword} 首批元数据 {time.time()-started:.2f}s '
                  f'来自 {source}', flush=True)
        with cond:
            state['seq'] += 1
            _e = REGISTRY.get(token)
            pending.append({'score': score, 'seq': state['seq'],
                            'token': token, 'payload': payload, 'source': source,
                            'key': _song_key(_e['song_info']) if _e else None})
            cond.notify_all()

    def _pick(lane):
        """从 pending 挑本车道最高分；同源已上屏越多扣分越多（混排）。"""
        best = None
        for item in pending:
            is_direct = item['source'] in DIRECT_SOURCES
            if (lane == 'direct') != is_direct:
                continue
            if item.get('key') and item['key'] in state['inflight_keys']:
                continue  # 同歌另一源正在验证，先验别的歌（混排+不浪费）
            eff = item['score'] - state['emitted_by_source'].get(item['source'], 0) * 16
            if best is None or eff > best[0]:
                best = (eff, item)
        if best is None:
            return None
        pending.remove(best[1])
        return best[1]

    def verify_worker(lane):
        timeout = RESOLVE_TIMEOUT if lane == 'direct' else SLOW_RESOLVE_TIMEOUT
        while True:
            with cond:
                while True:
                    if state['finished']:
                        return
                    if state['verified'] >= cap or \
                            state['verified'] + state['filtered'] >= VERIFY_MAX_ATTEMPTS or \
                            time.time() - started > 55:  # v33 持续流式补全，不25秒截断
                        if state['active_verify'] == 0:
                            state['finished'] = True
                            out.put(None)
                            cond.notify_all()
                            return
                        cond.wait(timeout=0.2)
                        continue
                    item = _pick(lane)
                    if item is not None:
                        entry = REGISTRY.get(item['token'])
                        _key = _song_key(entry['song_info']) if entry else None
                        if _key and _key in state['emitted_keys']:
                            continue  # 同歌已上屏，不占验证名额
                        # 慢源尝试上限，避免翻唱源刷满 attempts
                        att = state['attempts_by_source'].get(item['source'], 0)
                        if lane != 'direct' and att >= 60:
                            continue
                        state['attempts_by_source'][item['source']] = att + 1
                        if item.get('key'):
                            state['inflight_keys'].add(item['key'])
                        state['active_verify'] += 1
                        break
                    if state['sources_done'] >= total_sources and not pending \
                            and state['active_verify'] == 0:
                        state['finished'] = True
                        out.put(None)
                        cond.notify_all()
                        return
                    # 本车道无活但另一车道还有：等新元数据或收尾条件
                    if state['sources_done'] >= total_sources and \
                            state['active_verify'] == 0 and \
                            all((it['source'] in DIRECT_SOURCES) != (lane == 'direct')
                                for it in pending):
                        # 只剩另一车道的活且没人在验 -> 那边线程会处理；
                        # 若另一车道也无线程（源全直连等）则收尾防挂死
                        other = 'slow' if lane == 'direct' else 'direct'
                        has_other = any(
                            (s_ in DIRECT_SOURCES) == (other == 'direct')
                            for s_ in valid)
                        if not has_other:
                            state['finished'] = True
                            out.put(None)
                            cond.notify_all()
                            return
                    cond.wait(timeout=0.2)
            token, payload, source = item['token'], item['payload'], item['source']
            entry = REGISTRY.get(token)
            ok = False
            _vt = time.time()
            try:
                ok = bool(entry) and _verify_playable(entry, timeout=timeout)
            except Exception:
                ok = False
            if ok and entry:
                _key = _song_key(entry['song_info'])
                with cond:
                    if _key in state['emitted_keys']:
                        ok = False
                    else:
                        state['emitted_keys'].add(_key)
                        state['emitted_by_source'][source] = \
                            state['emitted_by_source'].get(source, 0) + 1
            with cond:
                state['active_verify'] -= 1
                if item.get('key'):
                    state['inflight_keys'].discard(item['key'])
                if ok:
                    state['verified'] += 1
                else:
                    state['filtered'] += 1
                cond.notify_all()
            if time.time() - _vt > 3 or (ok and not state.get('first_ok_logged')):
                state['first_ok_logged'] = state.get('first_ok_logged') or ok
                print(f'[search] {keyword} 验证 {source} ok={ok} '
                      f'{time.time()-_vt:.2f}s 累计 {time.time()-started:.2f}s', flush=True)
            if ok:
                payload = dict(payload)
                # v33 补封面异步，不堵验证流水线（旧版每首同步等0.4s）
                if not getattr(entry['song_info'], 'cover_url', None):
                    threading.Thread(target=lambda: _fill_cover(entry['song_info']), daemon=True).start()
                try:
                    payload.update(_track_payload(entry['song_info'], token))
                except Exception:
                    pass
                payload['playable'] = True
                payload['pending'] = False
                payload['lazy'] = False
                payload['score'] = item['score']
                emit('result', payload)
                _prefetch_cover(token)

    def run_source(source, query, penalty=0):
        buckets = []
        src_state = {'error': None}
        def worker():
            try:
                client = MANAGER.client(source)
                progress = _NullProgress()
                search_urls = client._constructsearchurls(
                    keyword=query, rule={}, request_overrides={})
                buckets.extend([] for _ in search_urls)
                # 第一页立即拉（首批），后续页错峰 1.5 秒扩量，不抢首批带宽
                threads = []
                for i, url in enumerate(search_urls):
                    if i == 0:
                        t = threading.Thread(target=_safe_search,
                            args=(client, query, url, buckets[i], progress), daemon=True)
                    else:
                        t = threading.Timer(0.3 * i, _safe_search,
                            args=(client, query, url, buckets[i], progress))
                        t.daemon = True
                    t.start(); threads.append(t)
                for t in threads: t.join()
            except Exception as err:
                src_state['error'] = err
        try:
            w = threading.Thread(target=worker, daemon=True)
            w.start()
            deadline = time.time() + PER_SOURCE_TIMEOUT + 4  # 含错峰后续页
            cursors, count = [], 0
            while True:
                while len(cursors) < len(buckets): cursors.append(0)
                count += _drain(buckets, cursors, source, seen_identifiers,
                                seen_lock, emit, collect=lambda tok, pay, sc, _s=source, _p=penalty: collect(tok, pay, sc - _p, _s), keyword=keyword,
                                triple_counts=triple_counts, key_counts=key_counts)
                if not w.is_alive() or time.time() > deadline: break
                time.sleep(0.08)
            while len(cursors) < len(buckets): cursors.append(0)
            count += _drain(buckets, cursors, source, seen_identifiers,
                            seen_lock, emit, collect=lambda tok, pay, sc, _s=source, _p=penalty: collect(tok, pay, sc - _p, _s), keyword=keyword,
                            triple_counts=triple_counts, key_counts=key_counts)
            if src_state['error'] is not None and count == 0:
                emit('source_error', {'source': source, 'message': str(src_state['error'])})
            else:
                emit('source_done', {'source': source, 'count': count,
                                     'timed_out': w.is_alive()})
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
        finally:
            with cond:
                state['sources_done'] += 1
                cond.notify_all()

    for _ in range(VERIFY_WORKERS):
        threading.Thread(target=verify_worker, args=('direct',), daemon=True).start()
    for _ in range(SLOW_VERIFY_WORKERS):
        threading.Thread(target=verify_worker, args=('slow',), daemon=True).start()
    for source in valid:
        emit('source_start', {'source': source,
                              'label': SUPPORTED_SOURCES[source]['label']})
    _fast_metadata(keyword, collect)
    for qi, query in enumerate(queries):
        for source in valid:
            if qi == 0:
                threading.Thread(target=run_source,
                                 args=(source, query, 0), daemon=True).start()
            else:
                threading.Timer(qi * 3.0, run_source,
                                args=(source, query, qi * 12)).start()

    total = 0
    _retried_fast = False
    _last_yield = time.time()
    try:
        while True:
            try:
                msg = out.get(timeout=1)
            except queue.Empty:
                # v38 冷搜首批慢时发心跳保活，避免代理/客户端把长连接
                # 当挂死断开（用户表现为一直搜不出来）；8 秒仍 0 首
                # 再补一轮快速元数据，不等整条流结束才有结果。
                if total == 0 and not _retried_fast and time.time() - started > 8:
                    _retried_fast = True
                    print(f'[search] {keyword} 8s 无首批，补快速元数据', flush=True)
                    _fast_metadata(keyword, collect)
                if time.time() - _last_yield >= 2:
                    _last_yield = time.time()
                    yield ': ping\n\n'
                if time.time() - started > 60:
                    break
                continue
            _last_yield = time.time()
            if msg is None:
                break
            if msg.startswith('event: result'):
                total += 1
            yield msg
            if total >= cap:
                break
    finally:
        with cond:
            state['finished'] = True
            cond.notify_all()
    yield f'event: done\ndata: {{"count": {total}, "playable": {total}, "filtered": {state["filtered"]}}}\n\n'


def _safe_search(client, keyword, url, bucket, progress):
    try:
        # 注意：musicdl 各具体源的 _search 签名只有 progress，没有 progress_id
        # （只有基类有），多传会 TypeError 并被吞掉，导致所有源恒为 0 条。
        client._search(keyword=keyword, search_url=url,
                        request_overrides={'timeout': (2, 3.5)},
                        song_infos=bucket, progress=progress)
    except Exception as err:
        print(f'[search] {getattr(client, "source", "?")} _search failed: '
              f'{type(err).__name__}: {err}', file=sys.stderr, flush=True)


def _drain(buckets, cursors, source, seen, lock, emit, collect=None, keyword='', triple_counts=None, key_counts=None):
    '''Emit every newly-appeared track across all page buckets; dedup by id.'''
    emitted = 0
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            try:
                if _is_junk(song_info, keyword):
                    continue
                raw_ident = getattr(song_info, 'identifier', None)
                # 按源隔离 id（不同源数字 id 可能撞车）；无 id 的不去重，
                # 避免 identifier=None 把后续不同版本全误杀。
                ident = (source, str(raw_ident)) if raw_ident else None
                # 完全相同才去重：同源同 id，或同名+同歌手+同专辑（跨源）
                triple = ('triple',
                          _clean_text(getattr(song_info, 'song_name', '')).lower(),
                          _clean_text(getattr(song_info, 'singers', '')).lower(),
                          _clean_text(getattr(song_info, 'album', '')).lower())
                with lock:
                    if ident is not None and ident in seen:
                        continue
                    # 同名同歌手同专辑最多保留 3 个源版本，验证失败还有替补
                    if triple[1] and triple_counts is not None and triple_counts.get(triple, 0) >= 3:
                        continue
                    # 同一首歌跨源最多留 2 个版本验证，避免重复验证堵流水线
                    skey = _song_key(song_info)
                    if key_counts is not None and skey[0] and key_counts.get(skey, 0) >= 2:
                        continue
                    if key_counts is not None and skey[0]:
                        key_counts[skey] = key_counts.get(skey, 0) + 1
                    if ident is not None:
                        seen.add(ident)
                    if triple[1] and triple_counts is not None:
                        triple_counts[triple] = triple_counts.get(triple, 0) + 1
                token = REGISTRY.add(song_info, source)
                payload = _track_payload(song_info, token)
                if collect is not None:
                    collect(token, payload, _relevance_score(song_info, keyword, source) - min(cursors[i] - 1, 50) * 2)
                else:
                    emit('result', payload)
                emitted += 1
            except Exception:
                continue
    return emitted



# ---------------------------------------------------------------------------
# 演示模式（MUSICDL_MOCK=1）：本地生成示例曲目，仅供验证界面/契约
# ---------------------------------------------------------------------------
_MOCK_WAV = None

def _mock_wav_bytes(seconds=12, freq=440.0):
    global _MOCK_WAV
    if _MOCK_WAV is not None:
        return _MOCK_WAV
    rate = 22050
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wf:
        wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(rate)
        frames = b''.join(
            struct.pack('<h', int(9000 * math.sin(2 * math.pi * freq * i / rate)
                                  * (1 - i / (rate * seconds))))
            for i in range(rate * seconds))
        wf.writeframes(frames)
    _MOCK_WAV = buf.getvalue()
    return _MOCK_WAV


def _mock_search_stream(keyword, sources):
    def emit(event, data):
        return f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n'
    total = 0
    demos = [
        ('演示曲目 · 星河', '声轨乐队', 'PWA 验证专辑'),
        ('演示曲目 · 海风', '声轨乐队', 'PWA 验证专辑'),
        ('演示曲目 · 夜行', '示例歌手', '离线样例'),
    ]
    for source in sources:
        yield emit('source_start', {'source': source, 'label': SUPPORTED_SOURCES[source]['label']})
        count = 0
        for name, singer, album in demos:
            song = SimpleNamespace(
                identifier=f'mock-{source}-{name}', source=source,
                song_name=f'{name}（{keyword}）', singers=singer, album=album,
                ext='wav', file_size='0.5 MB', duration='0:12',
                cover_url='mock://cover', download_url='mock://tone',
                lyric='[00:00.00]这是演示模式的示例歌词\n[00:03.00]用于验证歌词同步滚动\n[00:06.00]真实搜索请关闭 MUSICDL_MOCK\n[00:09.00]祝使用愉快',
                file_size_bytes=len(_mock_wav_bytes()))
            token = REGISTRY.add(song, source, headers={}, cookies={})
            yield emit('result', _track_payload(song, token))
            count += 1; total += 1
            time.sleep(0.15)
        yield emit('source_done', {'source': source, 'count': count, 'timed_out': False})
    yield emit('done', {'count': total})


def _mock_cover_svg(title='声轨'):
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">'
           '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
           '<stop offset="0" stop-color="#ffb46b"/><stop offset="1" stop-color="#ff6b9d"/>'
           '</linearGradient></defs><rect width="512" height="512" fill="url(#g)"/>'
           '<text x="50%" y="54%" font-size="120" fill="#fff" text-anchor="middle" '
           'font-family="sans-serif">♪</text></svg>')
    return Response(svg, mimetype='image/svg+xml',
                    headers={'Cache-Control': 'public, max-age=86400'})


# ---------------------------------------------------------------------------
# downloads: chunked, with live progress, using the musicdl-resolved URL
# ---------------------------------------------------------------------------
DOWNLOADS = {}
DL_LOCK = threading.Lock()


def _safe_name(name):
    name = re.sub(r'[\\/:*?"<>|]', '_', name or 'track').strip()
    return name[:120] or 'track'


def run_download(download_id, token):
    entry = REGISTRY.get(token)
    if not entry:
        _set_dl(download_id, status='error', message='曲目已过期，请重新搜索')
        return
    song = _resolve_track(entry, timeout=6)
    url = getattr(song, 'download_url', None)
    if url == 'mock://tone':
        source = entry['source']
        sub = os.path.join(DOWNLOAD_DIR, SUPPORTED_SOURCES.get(source, {}).get('short', source))
        os.makedirs(sub, exist_ok=True)
        fname = f"{_safe_name(str(song.song_name))} - {_safe_name(str(song.singers))}.wav"
        path = os.path.join(sub, fname)
        data = _mock_wav_bytes()
        _set_dl(download_id, status='downloading', total=len(data), downloaded=0, name=fname, path=path)
        with open(path, 'wb') as fp:
            for i in range(0, len(data), 65536):
                fp.write(data[i:i + 65536])
                _set_dl(download_id, downloaded=min(len(data), i + 65536), speed=1048576)
                time.sleep(0.05)
        _set_dl(download_id, status='done', downloaded=len(data), total=len(data), speed=0, name=fname, path=path)
        return
    if not isinstance(url, str) or not url.startswith('http'):
        _set_dl(download_id, status='error', message='该曲目没有可用的下载地址')
        return

    source = entry['source']
    sub = os.path.join(DOWNLOAD_DIR, SUPPORTED_SOURCES.get(source, {}).get('short', source))
    os.makedirs(sub, exist_ok=True)
    ext = (str(song.ext) or 'mp3').lstrip('.')
    fname = f"{_safe_name(str(song.song_name))} - {_safe_name(str(song.singers))}.{ext}"
    path = os.path.join(sub, fname)

    try:
        with requests.get(url, headers=entry['headers'], cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False) as resp:
            resp.raise_for_status()
            total = int(float(resp.headers.get('Content-Length', 0) or 0))
            if total <= 0:
                total = int(getattr(song, 'file_size_bytes', 0) or 0)
            _set_dl(download_id, status='downloading', total=total, downloaded=0,
                    name=fname, path=path)
            done = 0
            last = time.time()
            last_bytes = 0
            tmp = path + '.part'
            with open(tmp, 'wb') as fp:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if not chunk:
                        continue
                    fp.write(chunk)
                    done += len(chunk)
                    now = time.time()
                    if now - last >= 0.25:
                        speed = (done - last_bytes) / (now - last)
                        _set_dl(download_id, downloaded=done, total=total, speed=speed)
                        last, last_bytes = now, done
            os.replace(tmp, path)
            _set_dl(download_id, status='done', downloaded=done,
                    total=total or done, speed=0, name=fname, path=path)
    except Exception as err:
        _set_dl(download_id, status='error', message=str(err))


def _set_dl(download_id, **fields):
    with DL_LOCK:
        rec = DOWNLOADS.setdefault(download_id, {})
        rec.update(fields)
        rec['updated'] = time.time()


def _get_dl(download_id):
    with DL_LOCK:
        return dict(DOWNLOADS.get(download_id, {}))


# ---------------------------------------------------------------------------
# Flask app + routes
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)
_COVER_CACHE={}
_COVER_NEG={}
_COVER_LOCK=threading.Lock()
_COVER_SEM=threading.Semaphore(8)
_COVER_PREFETCH_SEM=threading.Semaphore(2)

def _fetch_cover(url, hd=False, prefetch=False):
    """封面小图/高清：连接池复用、快速失败、成功缓存、失败负缓存 30 秒。
    v29 修挂死：旧版信号量无超时排队，预取把 6 个名额占满后，
    /api/cover 请求排队可达 20 秒以上。现在预取走独立小信号量且
    抢不到就放弃，正式请求最多等 1.2 秒；单次拉取 (1.5,2.5) 超时、
    流式限字节，坏源快速失败回 404 让前端用占位图。"""
    url=_hd_cover(url) if hd else _small_cover(url)
    with _COVER_LOCK:
        hit=_COVER_CACHE.get(url)
        neg=_COVER_NEG.get(url,0)
    if hit:
        return hit
    if time.time()-neg<30:
        return None
    sem=_COVER_PREFETCH_SEM if prefetch else _COVER_SEM
    if not sem.acquire(timeout=0 if prefetch else 1.2):
        return None
    try:
        up=_HTTP.get(url,headers={'User-Agent':'Mozilla/5.0','Referer':'https://www.kuwo.cn/'},
                     timeout=(1.5,2.5),verify=False,stream=True)
        try:
            if up.ok and 'image' in up.headers.get('Content-Type','image'):
                cap=3*1024*1024 if hd else 1024*1024
                body=b''
                for chunk in up.iter_content(65536):
                    body+=chunk
                    if len(body)>cap:
                        break
                if body and len(body)<=cap:
                    ct=up.headers.get('Content-Type','image/jpeg')
                    with _COVER_LOCK:
                        if len(_COVER_CACHE)>500:_COVER_CACHE.clear()
                        _COVER_CACHE[url]=(body,ct)
                    return body,ct
        finally:
            up.close()
    except Exception:
        pass
    finally:
        sem.release()
    with _COVER_LOCK:
        # 预取失败只负缓存 5 秒，别挡住用户正式拉图重试
        _COVER_NEG[url]=time.time()-(25 if prefetch else 0)
    return None

def _prefetch_cover(token):
    """结果上屏后后台预取封面进服务端缓存；抢不到名额直接放弃，
    绝不和用户正式拉图抢连接。"""
    def work():
        entry=REGISTRY.get(token)
        if entry:
            url=getattr(entry['song_info'],'cover_url',None)
            if isinstance(url,str) and url.startswith('http'):
                _fetch_cover(url,prefetch=True)
    threading.Thread(target=work,daemon=True).start()
requests.packages.urllib3.disable_warnings()


@app.before_request
def _require_access_password():
    if not ACCESS_PASSWORD:
        return None
    if not request.path.startswith('/api/'):
        return None
    if request.path in ('/api/health', '/api/login') or request.path.startswith('/api/shouhu/'):
        return None
    cookie = request.cookies.get(AUTH_COOKIE) or ''
    if hmac.compare_digest(cookie, _auth_cookie_value()):
        return None
    header = request.headers.get('X-Access-Password') or ''
    if hmac.compare_digest(header, ACCESS_PASSWORD):
        return None
    if header and hmac.compare_digest(hashlib.sha256(header.encode()).hexdigest(), APP_KEY_SHA256):
        return None
    return jsonify({'error': '需要访问密码', 'auth_required': True}), 401


@app.route('/api/login', methods=['POST'])
def api_login():
    if not ACCESS_PASSWORD:
        return jsonify({'ok': True, 'auth_required': False})
    data = request.get_json(silent=True) or {}
    password = str(data.get('password') or '')
    if not hmac.compare_digest(password, ACCESS_PASSWORD):
        return jsonify({'error': '密码不对'}), 401
    resp = jsonify({'ok': True, 'auth_required': True})
    secure = request.is_secure or request.headers.get('X-Forwarded-Proto') == 'https'
    # max_age 10 年：浏览器实际上限约 400 天，效果即长期免输
    resp.set_cookie(AUTH_COOKIE, _auth_cookie_value(), max_age=10 * 365 * 24 * 3600,
                    httponly=True, samesite='Lax', secure=secure, path='/')
    return resp


@app.route('/api/logout', methods=['POST'])
def api_logout():
    resp = jsonify({'ok': True})
    resp.delete_cookie(AUTH_COOKIE, path='/')
    return resp


@app.route('/')
def index():
    resp = send_from_directory(STATIC_DIR, 'index.html')
    resp.headers['Cache-Control'] = 'no-cache'
    return resp


@app.route('/manifest.webmanifest')
def manifest():
    resp = send_from_directory(STATIC_DIR, 'manifest.webmanifest',
                               mimetype='application/manifest+json')
    resp.headers['Cache-Control'] = 'no-cache'
    return resp


@app.route('/sw.js')
def service_worker():
    resp = send_from_directory(STATIC_DIR, 'sw.js', mimetype='application/javascript')
    resp.headers['Cache-Control'] = 'no-cache'
    resp.headers['Service-Worker-Allowed'] = '/'
    return resp


@app.route('/api/health')
def api_health():
    # health 免鉴权：只给状态，不泄露内部路径/目录结构
    return jsonify({'ok': True, 'mock': MOCK_MODE,
                    'auth_required': bool(ACCESS_PASSWORD), 'sources': SOURCE_ORDER})


@app.route('/static/<path:fname>')
def static_files(fname):
    return send_from_directory(STATIC_DIR, fname)



@app.route('/api/source-config')
def api_source_config():
    return jsonify({'version': SOURCE_CONFIG['version'],
                    'qq_search': '/api/qq-search'})

@app.route('/api/qq-search')
def api_qq_search():
    """App 一次性后台兜底入口：源挂后台换，App 不用更新。"""
    q = (request.args.get('q') or '').strip()
    if not q:
        return jsonify({'results': [], 'via': ''})
    rows, via = _qq_search_rows(q)
    return jsonify({'results': rows, 'via': via,
                    'config_version': SOURCE_CONFIG['version']})

@app.route('/api/sources')
def api_sources():
    # 不可用源(QQ会员墙/酷狗咪咕汽水搜索空/千千解析全失败)不出现在选择里
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'], 'default': SUPPORTED_SOURCES[sid]['default']}
        for sid in SOURCE_ORDER if SUPPORTED_SOURCES[sid].get('available', True)
    ])


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES and SUPPORTED_SOURCES[s].get('available', True)]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']]
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400
    # v39 先选源再搜：source=netease/qq/kuwo/joox 单源秒显全部
    single = _SOURCE_ALIASES.get((request.args.get('source') or '').strip().lower())

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        if single:
            yield from _search_stream_source(keyword, single)
        else:
            # v41 恢复综合：五源并行秒显合并，点开解析完整版
            yield from _search_stream_all(keyword)

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


_SUGGEST_CACHE = {}

@app.route('/api/suggest')
def api_suggest():
    """搜索联想：网易云联想接口（实测可用），返回歌手/歌曲名列表。"""
    q = (request.args.get('q') or '').strip()
    if not q:
        return jsonify({'suggestions': []})
    hit = _SUGGEST_CACHE.get(q)
    if hit and time.time() - hit[0] < 600:
        return jsonify({'suggestions': hit[1]})
    suggestions = []
    try:
        r = _HTTP.post(
            'https://music.163.com/api/search/suggest/web?csrf_token=',
            data={'s': q, 'limit': 8},
            headers={'User-Agent': 'Mozilla/5.0',
                     'Referer': 'https://music.163.com/'},
            timeout=5, verify=False)
        result = (r.json() or {}).get('result') or {}
        for artist in result.get('artists') or []:
            name = _clean_text(artist.get('name'))
            if name and name not in suggestions:
                suggestions.append(name)
        for song in result.get('songs') or []:
            name = _clean_text(song.get('name'))
            singers = ' / '.join(_clean_text(a.get('name'))
                                  for a in song.get('artists') or [])
            label = f'{name} {singers}'.strip()
            if name and label not in suggestions:
                suggestions.append(label)
    except Exception as err:
        print(f'[suggest] {q} 失败: {err}', file=sys.stderr, flush=True)
    suggestions = suggestions[:10]
    if len(_SUGGEST_CACHE) > 128:
        _SUGGEST_CACHE.clear()
    _SUGGEST_CACHE[q] = (time.time(), suggestions)
    return jsonify({'suggestions': suggestions})


@app.route('/api/replay', methods=['POST'])
def api_replay():
    """最近播放/收藏点播：旧 token 和直链都会过期，按歌名+歌手重新
    搜索验证，返回一首此刻真能播的同名歌曲，绝不拿死链糊弄。"""
    data = request.get_json(silent=True) or {}
    name = _clean_text(data.get('song_name'))
    singers = _clean_text(data.get('singers'))
    if not name:
        return jsonify({'error': '缺少歌名'}), 400
    keyword = f'{name} {singers}'.strip()
    sources = [sid for sid in SOURCE_ORDER if SUPPORTED_SOURCES[sid]['default']]

    def match_score(pl):
        score = 0
        if _clean_text(pl.get('song_name')).lower() == name.lower():
            score += 100
        elif name.lower() in _clean_text(pl.get('song_name')).lower():
            score += 40
        singer_text = _clean_text(pl.get('singers')).lower()
        for part in re.split(r'[/、&]', singers):
            part = part.strip().lower()
            if part and part in singer_text:
                score += 50
        if pl.get('ext') == 'mp3':
            score += 10
        return score

    collected = []
    for msg in search_stream(keyword, sources):
        if msg.startswith('event: result'):
            try:
                payload = json.loads(msg.split('data: ', 1)[1])
            except Exception:
                continue
            if payload.get('playable'):
                collected.append(payload)
            # 找到歌名+歌手都对上的可播版就立即返回，不等凑满数量
            if collected and max(match_score(pl) for pl in collected) >= 150:
                break
            if len(collected) >= 8:
                break
    if not collected:
        return jsonify({'error': '这首歌暂时找不到可播版本'}), 502
    best = max(collected, key=match_score)
    return jsonify({'ok': True, 'track': best})


@app.route('/api/resolve/<token>', methods=['POST'])
def api_resolve(token):
    '''点击播放/下载前调用：懒解析直链与歌词，返回更新后的曲目信息。'''
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': '曲目已过期，请重新搜索'}), 404
    song = _resolve_track(entry)
    if _is_lazy(song):
        return jsonify({'error': '该曲目暂时解析不出播放地址，换一首或换个源试试',
                        'track': _track_payload(song, token)}), 502
    return jsonify({'ok': True, 'track': _track_payload(song, token)})


@app.route('/api/stream/<token>')
def api_stream(token):
    '''Proxy the upstream audio with Range support so <audio> can seek.'''
    entry = REGISTRY.get(token)
    if not entry:
        return 'expired', 404
    song = _resolve_track(entry, timeout=3.0)
    url = getattr(song, 'download_url', None)
    if url == 'mock://tone':
        data = _mock_wav_bytes()
        m = re.match(r'bytes=(\d+)-(\d*)', request.headers.get('Range', '') or '')
        if m:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else len(data) - 1
            end = min(end, len(data) - 1)
            chunk = data[start:end + 1]
            return Response(chunk, status=206, headers={
                'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
                'Content-Length': str(len(chunk)),
                'Content-Range': f'bytes {start}-{end}/{len(data)}'})
        return Response(data, headers={'Content-Type': 'audio/wav',
                                        'Accept-Ranges': 'bytes',
                                        'Content-Length': str(len(data))})
    if not isinstance(url, str) or not url.startswith('http'):
        # v42 刚竞速解析失败不再 refresh 重跑一遍，直接跨源兜底省 2.5s
        if True:
            if _cross_source_fallback(entry):
                song = entry['song_info']
                url = getattr(song, 'download_url', None)
            if not isinstance(url, str) or not url.startswith('http'):
                return 'no audio url', 502
    # v29: 不再播放前额外探活（多一次往返是首字节尖峰来源之一）；
    # 直接拉上游，失败才快速重解析重试，死链仍不会喂给播放器。

    range_header = request.headers.get('Range')

    def fetch_upstream():
        upstream_headers = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.kuwo.cn/'}
        upstream_headers.update(entry['headers'])
        if range_header:
            upstream_headers['Range'] = range_header
        return _HTTP.get(url, headers=upstream_headers,
                         cookies=entry['cookies'],
                         stream=True, timeout=(1.5, 8), verify=False)

    _fetch_t0 = time.time()
    try:
        up = fetch_upstream()
    except Exception:
        up = None
    if up is None and time.time() - _fetch_t0 < 2.5:
        # 瞬时网络抖动先同链接快速重试一次；已等超时则直接重解析，
        # 不再同链接再等一轮（首字节尖峰主因）
        try:
            up = fetch_upstream()
        except Exception:
            up = None
    if up is None or up.status_code not in (200, 206):
        if up is not None:
            up.close()
        # 上游拒绝/过期：重新解析一次再重试，仍失败才报错给前端移除该行
        if entry.get('source') != 'KugouMusicClient' and _refresh_entry(entry, timeout=2.5):
            song = entry['song_info']
            url = getattr(song, 'download_url', None)
            try:
                up = fetch_upstream()
            except Exception:
                up = None
        if up is None or up.status_code not in (200, 206):
            if up is not None:
                up.close()
            if _cross_source_fallback(entry):
                song = entry['song_info']
                url = getattr(song, 'download_url', None)
                try:
                    up = fetch_upstream()
                except Exception:
                    up = None
            if up is None or up.status_code not in (200, 206):
                if up is not None:
                    up.close()
                return 'upstream unavailable', 502

    # v32 播放时试听拦截：上游总大小已知且像试听（<1.8MB 或与时长不符）
    # 就重解析一次，仍是试听直接 502，绝不把 30 秒片段喂给播放器。
    def _upstream_total(resp):
        cr = resp.headers.get('Content-Range', '')
        if '/' in cr:
            try: return int(cr.rsplit('/', 1)[1])
            except Exception: pass
        if resp.status_code == 200:
            try: return int(resp.headers.get('Content-Length') or 0)
            except Exception: pass
        return 0
    _tot = _upstream_total(up)
    if _tot and _is_preview(song, _tot):
        up.close()
        if entry.get('source') != 'KugouMusicClient' and _refresh_entry(entry, timeout=2.5):
            song = entry['song_info']
            url = getattr(song, 'download_url', None)
            try:
                up = fetch_upstream()
            except Exception:
                up = None
            if up is not None and up.status_code in (200, 206):
                _tot = _upstream_total(up)
                if _tot and _is_preview(song, _tot):
                    up.close(); up = None
            elif up is not None:
                up.close(); up = None
        else:
            up = None
        if up is None and _cross_source_fallback(entry):
            song = entry['song_info']
            url = getattr(song, 'download_url', None)
            try:
                up = fetch_upstream()
            except Exception:
                up = None
            if up is not None and up.status_code in (200, 206):
                _tot = _upstream_total(up)
                if _tot and _is_preview(song, _tot):
                    up.close(); up = None
            elif up is not None:
                up.close(); up = None
        if up is None:
            return 'preview rejected', 502
    ext = (entry.get('fmt') or str(song.ext) or 'mp3').lstrip('.').lower()
    resp_headers = {
        'Content-Type': RESULT_EXT_TO_MIME.get(ext, 'audio/mpeg'),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
    }
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]
    if up.status_code == 200:
        resp_headers.pop('Content-Range', None)

    def generate():
        try:
            for chunk in up.iter_content(chunk_size=64 * 1024):
                if chunk:
                    yield chunk
        finally:
            up.close()

    return Response(stream_with_context(generate()), status=up.status_code,
                    headers=resp_headers)


@app.route('/api/cover/<token>')
def api_cover(token):
    '''Proxy cover art (small image, cached, fast-fail).'''
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if url == 'mock://cover':
        return _mock_cover_svg()
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    hd = request.args.get('hd') == '1'
    if hd:
        url = getattr(entry['song_info'], 'cover_hd_url', None) or url
    hit = _fetch_cover(url, hd=hd)
    if not hit and hd:
        hit = _fetch_cover(url)  # 高清拉不到回退小图，绝不给空图
    if not hit:
        return '', 404
    return Response(hit[0], headers={
        'Content-Type': hit[1],
        'Cache-Control': 'public, max-age=604800, immutable'})


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        # token 过期/后端重启后，App 带歌名+歌手仍可按名匹配多源歌词
        name = _clean_text(request.args.get('name'))
        if not name:
            return jsonify({'lyric': ''})
        import types as _t
        try:
            dur = float(request.args.get('duration') or 0)
        except Exception:
            dur = 0
        song = _t.SimpleNamespace(song_name=name,
                                  singers=_clean_text(request.args.get('artist')),
                                  lyric='', duration_s=dur or None,
                                  duration=_fmt_duration(dur) if dur else '',
                                  identifier='', raw_data={})
        return jsonify({'lyric': _fetch_lyric({'song_info': song, 'source': ''})})
    # v34 歌词链（网易云搜/酷我/QQ/LRCLIB 四路并行取最优），不再先触发慢解析；
    # 链上没有且曲目未解析时，才走原有解析兜底拿歌词。
    lyric = _fetch_lyric(entry)
    if not lyric and _is_lazy(entry['song_info']):
        song = _resolve_track(entry)
        lyric = (getattr(song, 'lyric', '') or '').strip()
        if lyric == 'NULL':
            lyric = ''
    return jsonify({'lyric': lyric})


@app.route('/api/download', methods=['POST'])
def api_download():
    data = request.get_json(force=True, silent=True) or {}
    token = data.get('token')
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': '曲目已过期，请重新搜索'}), 404
    download_id = uuid.uuid4().hex[:16]
    _set_dl(download_id, status='starting', downloaded=0, total=0,
            name=str(entry['song_info'].song_name))
    threading.Thread(target=run_download, args=(download_id, token), daemon=True).start()
    return jsonify({'download_id': download_id})


@app.route('/api/download/<download_id>/progress')
def api_download_progress(download_id):
    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        while True:
            rec = _get_dl(download_id)
            if not rec:
                yield 'event: error\ndata: {"message":"unknown download"}\n\n'
                return
            yield f'event: progress\ndata: {json.dumps(rec, ensure_ascii=False)}\n\n'
            if rec.get('status') in ('done', 'error'):
                return
            time.sleep(0.3)

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/file/<download_id>')
def api_file(download_id):
    rec = _get_dl(download_id)
    if not rec or rec.get('status') != 'done' or not rec.get('path'):
        return 'not ready', 404
    path = rec['path']
    return send_from_directory(os.path.dirname(path), os.path.basename(path), as_attachment=True)



# ---------------------------------------------------------------------------
# 守护 · 远程帮父母中转（与爱听共用服务器，轻量内存中转，不落盘）
# 父母端上传 JPEG 帧并轮询指令；孩子端拉帧并发送点按/滑动/返回/主页。
# 房间以 6 位连接码加入，父母/孩子各持随机令牌；10 分钟无活动自动清理。
# ---------------------------------------------------------------------------
import secrets as _secrets
_SHOUHU_LOCK = threading.Lock()
_SHOUHU_ROOMS = {}

def _shouhu_cleanup(now=None):
    now = now or time.time()
    dead = [c for c, r in _SHOUHU_ROOMS.items() if now - r['seen'] > 600]
    for c in dead:
        _SHOUHU_ROOMS.pop(c, None)

def _shouhu_room(code, token, role):
    if not code or not token:
        return None
    with _SHOUHU_LOCK:
        _shouhu_cleanup()
        room = _SHOUHU_ROOMS.get(code)
        if not room:
            return None
        expect = room['parent_token'] if role == 'parent' else room.get('child_token')
        if not expect or not hmac.compare_digest(str(token), str(expect)):
            return None
        room['seen'] = time.time()
        return room

@app.route('/api/shouhu/create', methods=['POST'])
def shouhu_create():
    with _SHOUHU_LOCK:
        _shouhu_cleanup()
        if len(_SHOUHU_ROOMS) >= 50:
            return jsonify({'error': '房间已满，请稍后再试'}), 429
        for _ in range(100):
            code = ''.join(_secrets.choice('0123456789') for _ in range(6))
            if code not in _SHOUHU_ROOMS:
                break
        token = _secrets.token_urlsafe(24)
        _SHOUHU_ROOMS[code] = {
            'parent_token': token, 'child_token': None, 'frame': None,
            'seq': 0, 'w': 0, 'h': 0, 'commands': [], 'ended': False,
            'msgs': {'parent': [], 'child': []}, 'audio': {'parent': [], 'child': []},
            'seen': time.time(), 'created': time.time(),
        }
    return jsonify({'ok': True, 'code': code, 'token': token})

@app.route('/api/shouhu/join', methods=['POST'])
def shouhu_join():
    data = request.get_json(silent=True) or {}
    code = str(data.get('code') or '').strip()
    with _SHOUHU_LOCK:
        _shouhu_cleanup()
        room = _SHOUHU_ROOMS.get(code)
        if not room or room['ended']:
            return jsonify({'error': '连接码不对或已结束'}), 404
        token = _secrets.token_urlsafe(24)
        room['child_token'] = token
        room['seen'] = time.time()
    return jsonify({'ok': True, 'code': code, 'token': token})

@app.route('/api/shouhu/frame', methods=['POST'])
def shouhu_frame_upload():
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), 'parent')
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    body = request.get_data(cache=False) or b''
    if not body or len(body) > 600 * 1024:
        return jsonify({'error': '帧过大'}), 413
    with _SHOUHU_LOCK:
        room['frame'] = body
        room['seq'] += 1
        room['w'] = int(request.args.get('w') or 0)
        room['h'] = int(request.args.get('h') or 0)
        seq = room['seq']
    return jsonify({'ok': True, 'seq': seq})

@app.route('/api/shouhu/frame', methods=['GET'])
def shouhu_frame_get():
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), 'child')
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    if room['ended']:
        return jsonify({'error': '已结束', 'ended': True}), 410
    since = int(request.args.get('since') or 0)
    # 轻量长轮询：最多等 1.5 秒等新帧，减少空转请求
    deadline = time.time() + 1.5
    while time.time() < deadline:
        with _SHOUHU_LOCK:
            if room['frame'] and room['seq'] > since:
                resp = Response(room['frame'], mimetype='image/jpeg')
                resp.headers['X-Shouhu-Seq'] = str(room['seq'])
                resp.headers['X-Shouhu-W'] = str(room['w'])
                resp.headers['X-Shouhu-H'] = str(room['h'])
                resp.headers['Cache-Control'] = 'no-store'
                return resp
            if room['ended']:
                return jsonify({'error': '已结束', 'ended': True}), 410
        time.sleep(0.05)
    return ('', 204)

@app.route('/api/shouhu/command', methods=['POST'])
def shouhu_command():
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), 'child')
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    data = request.get_json(silent=True) or {}
    if data.get('type') not in ('tap', 'swipe', 'back', 'home', 'recents', 'end', 'volume', 'brightness', 'open', 'clipboard', 'getclipboard', 'lock', 'notifications'):
        return jsonify({'error': '指令不对'}), 400
    with _SHOUHU_LOCK:
        if len(room['commands']) < 50:
            room['commands'].append(data)
        if data.get('type') == 'end':
            room['ended'] = True
    return jsonify({'ok': True})

@app.route('/api/shouhu/commands', methods=['GET'])
def shouhu_commands():
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), 'parent')
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    deadline = time.time() + 1.5
    while time.time() < deadline:
        with _SHOUHU_LOCK:
            if room['commands']:
                cmds = room['commands'][:]
                room['commands'].clear()
                return jsonify({'ok': True, 'commands': cmds, 'child': bool(room.get('child_token'))})
        time.sleep(0.05)
    with _SHOUHU_LOCK:
        child = bool(room.get('child_token'))
    return jsonify({'ok': True, 'commands': [], 'child': child})

@app.route('/api/shouhu/message', methods=['POST'])
def shouhu_message():
    role = 'parent' if request.args.get('role') == 'parent' else 'child'
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), role)
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    text = str((request.get_json(silent=True) or {}).get('text') or '')[:500].strip()
    if not text:
        return jsonify({'error': '消息为空'}), 400
    other = 'child' if role == 'parent' else 'parent'
    with _SHOUHU_LOCK:
        room.setdefault('msgs', {'parent': [], 'child': []})[other].append({'from': role, 'text': text, 'ts': int(time.time())})
        room['msgs'][other] = room['msgs'][other][-50:]
    return jsonify({'ok': True})

@app.route('/api/shouhu/messages', methods=['GET'])
def shouhu_messages():
    role = 'parent' if request.args.get('role') == 'parent' else 'child'
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), role)
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    with _SHOUHU_LOCK:
        msgs = room.setdefault('msgs', {'parent': [], 'child': []})[role][:]
        room['msgs'][role].clear()
    return jsonify({'ok': True, 'messages': msgs})

@app.route('/api/shouhu/audio', methods=['POST'])
def shouhu_audio_upload():
    role = 'parent' if request.args.get('role') == 'parent' else 'child'
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), role)
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    body = request.get_data(cache=False) or b''
    if not body or len(body) > 128 * 1024:
        return jsonify({'error': '音频过大'}), 413
    other = 'child' if role == 'parent' else 'parent'
    with _SHOUHU_LOCK:
        q = room.setdefault('audio', {'parent': [], 'child': []})[other]
        q.append(body)
        del q[:-24]
    return jsonify({'ok': True})

@app.route('/api/shouhu/audio', methods=['GET'])
def shouhu_audio_get():
    role = 'parent' if request.args.get('role') == 'parent' else 'child'
    room = _shouhu_room(request.args.get('code'), request.headers.get('X-Shouhu-Token'), role)
    if not room:
        return jsonify({'error': '房间不存在'}), 404
    deadline = time.time() + 1.2
    while time.time() < deadline:
        with _SHOUHU_LOCK:
            q = room.setdefault('audio', {'parent': [], 'child': []})[role]
            if q:
                return Response(q.pop(0), mimetype='application/octet-stream')
            if room['ended']:
                return jsonify({'error': '已结束'}), 410
        time.sleep(0.04)
    return ('', 204)

@app.route('/api/shouhu/end', methods=['POST'])
def shouhu_end():
    data = request.get_json(silent=True) or {}
    role = 'parent' if data.get('role') == 'parent' else 'child'
    room = _shouhu_room(data.get('code'), request.headers.get('X-Shouhu-Token'), role)
    if room:
        with _SHOUHU_LOCK:
            room['ended'] = True
            room['commands'].append({'type': 'end'})
    return jsonify({'ok': True})


if __name__ == '__main__':
    port = int(os.environ.get('PORT', '8765'))
    host = os.environ.get('HOST', '0.0.0.0')
    mode = '（演示模式 MUSICDL_MOCK=1）' if MOCK_MODE else ''
    print(f'\n  声轨 · musicdl 手机版{mode}')
    print(f'  本机访问:   http://127.0.0.1:{port}')
    print(f'  手机访问:   http://<电脑局域网IP>:{port}（与电脑同一 Wi-Fi）\n')
    if not MOCK_MODE:
        # 启动即预建各源客户端（导入耗时数秒），别让首个用户搜索承担
        def _build_clients():
            for sid in SOURCE_ORDER:
                if SUPPORTED_SOURCES[sid]['default']:
                    try: MANAGER.client(sid)
                    except Exception: pass
        threading.Thread(target=_build_clients, daemon=True).start()
    if not MOCK_MODE and os.environ.get('MUSICDL_PREWARM','1')=='1':
        # v27 预热：串行小批量、用户搜索时避让。旧版 5 路并行各验 32-48 首，
        # 开机后几分钟把解析/探活并发全占满，用户搜索排队（线上晴天 0 首主因之一）。
        def _warm_one(kw, defaults, cap=24):
            try:
                with _SEARCH_CACHE_LOCK:
                    hit=_SEARCH_CACHE.get((kw.strip().lower(),tuple(defaults)))
                if hit and time.time()-hit[0]<600 and (len(hit)<=2 or hit[2]>DEGRADED_CACHE_TTL): return
                while _ACTIVE_SEARCHES[0]>0:
                    time.sleep(2)
                collected=[]
                for msg in _search_stream_live(kw,defaults,max_playable=cap):
                    if msg.startswith('event: result'):
                        _p=json.loads(msg.split('data: ',1)[1])
                        if _p.get('playable'):collected.append(_p)
                if collected:
                    _cache_put(kw,defaults,collected)
                    print(f'[prewarm] {kw}: {len(collected)} 首',flush=True)
            except Exception as err:
                print(f'[prewarm] {kw} 失败: {err}',file=sys.stderr,flush=True)
        def _prewarm():
            defaults=[sid for sid in SOURCE_ORDER if SUPPORTED_SOURCES[sid]['default']]
            for sid in defaults:
                try:MANAGER.client(sid)
                except Exception:pass
            for kw in ('晴天','周杰伦','热门歌曲'):
                _warm_one(kw,defaults,12)
            while True:
                time.sleep(900)
                for kw in ('晴天','周杰伦','热门歌曲','抖音热歌','经典老歌'):
                    _warm_one(kw,defaults,20)
        _cache_restore()
        # v40 停用重预热：多源验证预热把后端压挂两次（health超时/搜不出），只靠选源秒显+缓存
    # v37 防挂死：Flask 开发服务器在大量 SSE/拉流并发下会假死（health 超时、点歌不播），
    # 改用 Waitress 多线程；未装时回退 Flask threaded。
    try:
        from waitress import serve
        print(f'[v42] waitress serve {host}:{port} threads=48', flush=True)
        serve(app, host=host, port=port, threads=48, channel_timeout=120, cleanup_interval=5)
    except ImportError:
        app.run(host=host, port=port, threaded=True, debug=False)
