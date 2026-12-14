(function () {
    'use strict';

    var VERSION_URLS = [
        'https://milk.starleave.cn/api/backup/version',
        'https://milk.starleave.cn/version.json'
    ];

    function isNativeApp() {
        try {
            return !!(window.Capacitor
                && typeof window.Capacitor.isNativePlatform === 'function'
                && window.Capacitor.isNativePlatform());
        } catch (e) {
            return false;
        }
    }

    function getCurrentVersion() {
        return {
            version: window.APP_VERSION || '1.0.0',
            versionCode: typeof window.APP_VERSION_CODE === 'number' ? window.APP_VERSION_CODE : 1
        };
    }

    function injectStyles() {
        if (document.getElementById('app-updater-style')) return;
        var s = document.createElement('style');
        s.id = 'app-updater-style';
        s.textContent = [
            '#app-update-overlay {',
            '  position: fixed; inset: 0; z-index: 99999;',
            '  background: rgba(0, 0, 0, 0.72);',
            '  backdrop-filter: blur(6px);',
            '  display: flex; align-items: center; justify-content: center;',
            '  padding: 20px;',
            '}',
            '#app-update-card {',
            '  width: min(92vw, 370px);',
            '  background: var(--secondary-bg, #181a20);',
            '  color: var(--text-primary, #f0f0f0);',
            '  border: 1px solid var(--border-color, #2e323f);',
            '  border-radius: 18px;',
            '  padding: 22px 20px;',
            '  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);',
            '  font-family: var(--font-family, sans-serif);',
            '}',
            '.au-badge {',
            '  display: inline-block; font-size: 11px; font-weight: 600;',
            '  padding: 3px 9px; border-radius: 999px; margin-bottom: 10px;',
            '  background: rgba(255, 77, 79, 0.16); color: #ff6b6b;',
            '}',
            '.au-badge.optional { background: rgba(197, 164, 126, 0.18); color: var(--accent-color, #c5a47e); }',
            '.au-title { font-size: 17px; font-weight: 700; margin-bottom: 6px; }',
            '.au-ver { font-size: 12px; color: var(--text-secondary, #9aa0ae); margin-bottom: 12px; }',
            '.au-log {',
            '  font-size: 13px; line-height: 1.6; white-space: pre-wrap;',
            '  background: var(--primary-bg, rgba(255,255,255,0.05));',
            '  padding: 10px 12px; border-radius: 10px; margin-bottom: 16px;',
            '  max-height: 160px; overflow-y: auto;',
            '}',
            '.au-actions { display: flex; gap: 10px; }',
            '.au-btn {',
            '  flex: 1; border: none; border-radius: 11px; padding: 10px 14px;',
            '  font-size: 14px; font-weight: 600; cursor: pointer;',
            '}',
            '.au-btn-ghost { background: var(--primary-bg, #2b2f3a); color: var(--text-primary, #e8eaed); }',
            '.au-btn-primary { background: var(--accent-color, #c5a47e); color: #ffffff; }'
        ].join('\n');
        document.head.appendChild(s);
    }

    function openDownload(url) {
        if (!url) return;
        try {
            if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser) {
                window.Capacitor.Plugins.Browser.open({ url: url });
                return;
            }
        } catch (e) {}
        window.open(url, '_blank');
    }

    function showUpdateModal(remote, current, isForced) {
        injectStyles();
        var old = document.getElementById('app-update-overlay');
        if (old) old.remove();

        var overlay = document.createElement('div');
        overlay.id = 'app-update-overlay';

        var card = document.createElement('div');
        card.id = 'app-update-card';

        var badge = document.createElement('div');
        badge.className = 'au-badge' + (isForced ? '' : ' optional');
        badge.textContent = isForced ? '重要强制更新' : '发现新版本';
        card.appendChild(badge);

        var title = document.createElement('div');
        title.className = 'au-title';
        title.textContent = isForced ? '请更新到最新版本以继续使用' : '传讯有新版本可更新';
        card.appendChild(title);

        var ver = document.createElement('div');
        ver.className = 'au-ver';
        ver.textContent = '当前版本 v' + current.version + ' → 最新版本 v' + (remote.version || '?');
        card.appendChild(ver);

        if (remote.changelog) {
            var log = document.createElement('div');
            log.className = 'au-log';
            log.textContent = String(remote.changelog);
            card.appendChild(log);
        }

        var actions = document.createElement('div');
        actions.className = 'au-actions';

        if (!isForced) {
            var laterBtn = document.createElement('button');
            laterBtn.type = 'button';
            laterBtn.className = 'au-btn au-btn-ghost';
            laterBtn.textContent = '稍后再说';
            laterBtn.addEventListener('click', function () { overlay.remove(); });
            actions.appendChild(laterBtn);
        }

        var dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'au-btn au-btn-primary';
        dlBtn.textContent = '立即下载更新';
        dlBtn.addEventListener('click', function () {
            var dlUrl = remote.downloadUrl || '';
            if (dlUrl && remote.versionCode) {
                dlUrl += (dlUrl.indexOf('?') === -1 ? '?' : '&') + 'v=' + encodeURIComponent(remote.version || '') + '&code=' + encodeURIComponent(String(remote.versionCode));
            }
            openDownload(dlUrl);
        });
        actions.appendChild(dlBtn);

        card.appendChild(actions);
        overlay.appendChild(card);

        if (!isForced) {
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) overlay.remove();
            });
        }

        document.body.appendChild(overlay);
    }

    async function fetchRemoteVersion() {
        var lastErr = null;
        for (var i = 0; i < VERSION_URLS.length; i++) {
            try {
                var resp = await fetch(VERSION_URLS[i] + '?t=' + Date.now(), { cache: 'no-store' });
                if (!resp.ok) throw new Error('HTTP ' + resp.status);
                var data = await resp.json();
                if (data && typeof data === 'object') return data;
            } catch (e) {
                lastErr = e;
            }
        }
        throw lastErr || new Error('无法获取版本信息');
    }

    function isUserBusyTyping() {
        try {
            var ae = document.activeElement;
            if (ae) {
                var tag = (ae.tagName || '').toUpperCase();
                if (tag === 'TEXTAREA' || ae.isContentEditable) return true;
                if (tag === 'INPUT') {
                    var itype = (ae.type || 'text').toLowerCase();
                    if (itype !== 'button' && itype !== 'submit' && itype !== 'checkbox' && itype !== 'radio' && itype !== 'hidden') {
                        return true;
                    }
                }
            }
            var msgInp = document.getElementById('message-input');
            if (msgInp && typeof msgInp.value === 'string' && msgInp.value.trim().length > 0) {
                return true;
            }
        } catch (e) {}
        return false;
    }

    async function checkNow(opts) {
        opts = opts || {};
        var silent = !!opts.silent;
        try {
            var remote = await fetchRemoteVersion();
            var current = getCurrentVersion();
            var remoteCode = Number(remote.versionCode) || 0;
            var minCode = Number(remote.minVersionCode) || 0;

            if (remoteCode > current.versionCode) {
                var isForced = Boolean(remote.forceUpdate) || (current.versionCode < minCode);
                if (isForced && window.CloudBackup && typeof window.CloudBackup.uploadNow === 'function') {
                    try { window.CloudBackup.uploadNow({ silent: true, force: true }); } catch (e) {}
                }
                showUpdateModal(remote, current, isForced);
                return { hasUpdate: true, forced: isForced, remote: remote };
            }

            // 原生 APK 前端热更新：当不需要重装 APK 时，检查 webVersion 增量拉取离线资源包
            var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AlbumSync;
            if (isNativeApp() && plugin && typeof plugin.applyHotUpdate === 'function' && remote.webVersion) {
                var remoteWebVer = String(remote.webVersion);
                var installedWebVer = localStorage.getItem('milk_apk_web_ver') || '';
                if (typeof plugin.getHotUpdateInfo === 'function') {
                    try {
                        var hotInfo = await plugin.getHotUpdateInfo();
                        if (hotInfo && hotInfo.activeWebVersion) {
                            installedWebVer = String(hotInfo.activeWebVersion);
                            if (localStorage.getItem('milk_apk_web_ver') !== installedWebVer) {
                                localStorage.setItem('milk_apk_web_ver', installedWebVer);
                            }
                        }
                    } catch (e) {}
                }
                var guardVer = sessionStorage.getItem('milk_apk_hot_guard') || '';
                if (remoteWebVer !== installedWebVer && guardVer !== remoteWebVer) {
                    sessionStorage.setItem('milk_apk_hot_guard', remoteWebVer);
                    var shouldReloadNow = !silent || !isUserBusyTyping();
                    if (!silent && typeof showNotification === 'function') {
                        showNotification('正在下载前端热更新 (' + remoteWebVer + ')…', 'info', 3000);
                    }
                    try {
                        await plugin.applyHotUpdate({
                            url: 'https://milk.starleave.cn/api/backup/web-bundle',
                            webVersion: remoteWebVer,
                            reloadNow: shouldReloadNow
                        });
                        localStorage.setItem('milk_apk_web_ver', remoteWebVer);
                        return { hasUpdate: true, hotUpdated: true, reloaded: shouldReloadNow, webVersion: remoteWebVer };
                    } catch (hotErr) {
                        console.warn('[app-updater] APK 前端热更新失败:', hotErr);
                    }
                }
            }

            if (!silent && typeof showNotification === 'function') {
                showNotification('当前已是最新版本（v' + current.version + ' / code ' + current.versionCode + '）', 'success', 3000);
            }
            return { hasUpdate: false, remote: remote };
        } catch (err) {
            console.warn('[app-updater] 检查更新失败:', err);
            if (!silent && typeof showNotification === 'function') {
                showNotification('检查更新失败：' + ((err && err.message) || '网络错误'), 'warning', 3500);
            }
            return { hasUpdate: false, error: err };
        }
    }

    function injectSettingsCheckButton() {
        if (!isNativeApp()) return;
        var btnContainer = document.querySelector('#settings-modal .modal-buttons');
        if (!btnContainer || document.getElementById('app-check-update-btn')) return;
        var current = getCurrentVersion();
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'app-check-update-btn';
        btn.className = 'modal-btn modal-btn-primary';
        btn.textContent = '检查更新 (v' + current.version + ')';
        btn.addEventListener('click', function () {
            checkNow({ silent: false });
        });
        btnContainer.insertBefore(btn, btnContainer.firstChild);
    }

    // 原生 App 启动后自动检查更新通道
    function scheduleCheck() {
        injectSettingsCheckButton();
        if (isNativeApp()) {
            setTimeout(function () { checkNow({ silent: true }); }, 1500);
        }
    }
    if (document.readyState === 'complete') {
        scheduleCheck();
    } else {
        window.addEventListener('load', scheduleCheck);
    }

    window.AppUpdater = {
        isNativeApp: isNativeApp,
        getCurrentVersion: getCurrentVersion,
        checkNow: checkNow
    };
})();
