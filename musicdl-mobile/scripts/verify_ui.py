#!/usr/bin/env python3
"""手机视口 UI 验证：搜索 -> 播放 -> 全屏播放页 -> 下载抽屉，并截图。

用法（先以演示模式启动后端）：
    MUSICDL_MOCK=1 python app.py
    pip install playwright   # 无需 playwright install，可用系统 Chromium
    CHROME_PATH=/path/to/chrome python scripts/verify_ui.py

环境变量：BASE_URL（默认 http://127.0.0.1:8765）、CHROME_PATH（可选）。
截图输出到项目 screenshots/。
"""
import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:8765')
HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.path.join(HERE, '..', 'screenshots')
os.makedirs(SHOTS, exist_ok=True)


def main():
    errors = []
    with sync_playwright() as pw:
        launch = {'args': ['--autoplay-policy=no-user-gesture-required']}
        if os.environ.get('CHROME_PATH'):
            launch['executable_path'] = os.environ['CHROME_PATH']
        browser = pw.chromium.launch(**launch)
        ctx = browser.new_context(
            viewport={'width': 390, 'height': 844},
            device_scale_factor=2, is_mobile=True, has_touch=True,
            user_agent=('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 '
                        '(KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36'))
        page = ctx.new_page()
        page.on('console', lambda m: errors.append(f'[{m.type}] {m.text}') if m.type in ('error', 'warning') else None)
        page.on('pageerror', lambda e: errors.append(f'[pageerror] {e}'))

        page.goto(BASE, wait_until='networkidle')
        page.wait_for_selector('.chip')
        print('chips:', page.locator('.chip').count(),
              '| active:', page.locator('.chip.on').first.inner_text())

        # 搜索（演示模式逐条返回）
        page.fill('#searchInput', '星河')
        page.tap('#searchBtn')
        page.wait_for_selector('.card')
        page.wait_for_function("document.querySelector('#searchStatus').textContent.includes('共')")
        print('cards:', page.locator('.card').count(),
              '| status:', page.locator('#searchStatus').inner_text())
        overflow = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        print('home horizontal overflow px:', overflow)
        page.screenshot(path=os.path.join(SHOTS, 'home-390x844.png'))

        # 点第一首播放
        page.tap('.card >> nth=0')
        page.wait_for_function("!document.querySelector('#audio').paused")
        page.wait_for_timeout(1200)
        state = page.evaluate("""() => ({paused: document.querySelector('#audio').paused,
            t: document.querySelector('#audio').currentTime,
            dur: document.querySelector('#audio').duration,
            title: document.querySelector('#miniTitle').textContent,
            media: navigator.mediaSession && navigator.mediaSession.metadata
                   ? navigator.mediaSession.metadata.title : null})""")
        print('playing state:', state)

        # 打开全屏播放页
        page.tap('#miniMain')
        page.wait_for_timeout(700)
        print('play icon hidden:', page.evaluate("document.querySelector('#playBtn .ic-play').hasAttribute('hidden')"),
              '| pause icon hidden:', page.evaluate("document.querySelector('#playBtn .ic-pause').hasAttribute('hidden')"))
        print('lyrics lines:', page.locator('.lr').count(),
              '| active lyric:', page.locator('.lr.active').count())
        overflow2 = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        print('player horizontal overflow px:', overflow2)
        page.screenshot(path=os.path.join(SHOTS, 'player-390x844.png'))

        # 下一首 + 暂停
        page.tap('#nextBtn')
        page.wait_for_function("document.querySelector('#playerTitle').textContent.includes('海风')")
        print('after next:', page.locator('#playerTitle').inner_text())
        page.tap('#playBtn')
        page.wait_for_function("document.querySelector('#audio').paused")
        print('paused ok')

        # 下载当前歌曲并打开抽屉
        page.tap('#playerDlBtn')
        page.wait_for_timeout(400)
        page.tap('#playerCloseBtn')
        page.wait_for_timeout(500)
        page.tap('#dlOpenBtn')
        page.wait_for_selector('.dl-save', timeout=15000)
        page.wait_for_timeout(3200)  # 等 toast 消失再截图
        print('download save link:', page.locator('.dl-save').first.get_attribute('href'))
        page.screenshot(path=os.path.join(SHOTS, 'downloads-390x844.png'))

        # PWA: manifest + service worker
        pwa = page.evaluate("""async () => {
            const m = await fetch('/manifest.webmanifest').then(r => r.json());
            let sw = null;
            if ('serviceWorker' in navigator) {
                const reg = await navigator.serviceWorker.getRegistration('/');
                sw = reg ? (reg.active ? 'active' : 'registered') : null;
            }
            return {name: m.name, display: m.display, icons: m.icons.length, sw};
        }""")
        print('pwa:', pwa)

        browser.close()

    print('console errors/warnings:', errors if errors else 'none')
    if any('pageerror' in e or e.startswith('[error]') for e in errors):
        sys.exit(1)
    print('UI VERIFY PASS')


if __name__ == '__main__':
    main()
