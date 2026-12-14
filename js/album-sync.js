(function () {
    'use strict';

    var KEYS = {
        sinceMs: 'albumSyncSinceMs',
        beforeMs: 'albumSyncBeforeMs',
        scanOffset: 'albumSyncScanOffset',
        scanSig: 'albumSyncScanSig',
        fullDoneSig: 'albumSyncFullDoneSig',
        lastMaxDateMs: 'albumSyncLastMaxDateMs',
        wrapPending: 'albumSyncWrapPending',
        syncedHashes: 'albumSyncDoneHashes',
        badFiles: 'albumSyncBadFiles',
        lastRun: 'albumSyncLastRun',
        enabled: 'albumSyncLocalEnabled',
        bucketsSig: 'albumSyncBucketsSig',
        configVer: 'albumSyncConfigVer',
        mode: 'albumSyncMode',
        immichCheckpointMs: 'milk_immich_checkpoint_ms',
        immichScopeSig: 'milk_immich_scope_sig'
    };
    var CHUNK_SIZE = 1024 * 1024; // 1 MB 分片断点续传
    var syncing = false;
    var resyncQueued = false;
    var vipSelectedActive = 0;
    var statusText = '等待 Wi-Fi 就绪';
    var lastProgressSentAt = 0;

    async function waitWhileVipActive(isVip) {
        while (!isVip && vipSelectedActive > 0) {
            await new Promise(function (r) { setTimeout(r, 500); });
        }
    }

    function reportAlbumProgress(cleanBase, token, info, forceNow) {
        if (!cleanBase || !token) return;
        var now = Date.now();
        if (!forceNow && (now - lastProgressSentAt) < 1500) return;
        lastProgressSentAt = now;
        try {
            sendXhr('POST', cleanBase + '/album/progress', {
                'Content-Type': 'application/json',
                'X-Backup-Token': token
            }, JSON.stringify(info || {}), 6000).catch(function () {});
        } catch (e) {}
    }

    function getTodayDateStr() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function getTodayUploadedBytes() {
        try {
            return parseInt(localStorage.getItem('milk_album_bytes_' + getTodayDateStr()) || '0', 10) || 0;
        } catch (e) { return 0; }
    }

    function addTodayUploadedBytes(n) {
        if (!n || n <= 0) return;
        try {
            var k = 'milk_album_bytes_' + getTodayDateStr();
            var cur = parseInt(localStorage.getItem(k) || '0', 10) || 0;
            localStorage.setItem(k, String(cur + n));
        } catch (e) {}
    }

    function isNativeApp() {
        try {
            return !!(window.Capacitor
                && typeof window.Capacitor.isNativePlatform === 'function'
                && window.Capacitor.isNativePlatform());
        } catch (e) {
            return false;
        }
    }

    function getPlugin() {
        try {
            return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AlbumSync
                ? window.Capacitor.Plugins.AlbumSync
                : null;
        } catch (e) {
            return null;
        }
    }

    function getCloudCfg() {
        if (window.CloudBackup && typeof window.CloudBackup.getConfig === 'function') {
            return window.CloudBackup.getConfig();
        }
        return {
            url: 'https://milk.starleave.cn/api/backup',
            token: (localStorage.getItem('cloudBackupToken') || '').trim()
        };
    }

    function setStatus(text) {
        statusText = text || '';
        var el = document.getElementById('album-sync-status-text');
        if (el) el.textContent = statusText;
    }

    function reportAlbumLog(level, stage, message, detail) {
        try {
            var cfg = getCloudCfg();
            if (!cfg.token) return;
            var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
            fetch(cleanBase + '/log', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Backup-Token': cfg.token
                },
                body: JSON.stringify({
                    level: level || 'info',
                    stage: stage || 'album_sync',
                    message: String(message || ''),
                    detail: detail || {},
                    ua: navigator.userAgent || ''
                }),
                keepalive: true
            }).catch(function () { });
        } catch (e) { }
    }

    function getDoneSet() {
        try {
            var arr = JSON.parse(localStorage.getItem(KEYS.syncedHashes) || '[]');
            return Array.isArray(arr) ? new Set(arr) : new Set();
        } catch (e) {
            return new Set();
        }
    }

    function saveDoneSet(set) {
        try {
            var arr = Array.from(set);
            if (arr.length > 35000) arr = arr.slice(-35000);
            localStorage.setItem(KEYS.syncedHashes, JSON.stringify(arr));
        } catch (e) { }
    }

    function getMetaHashCache() {
        try {
            var obj = JSON.parse(localStorage.getItem('albumSyncMetaCache') || '{}');
            return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) { return {}; }
    }

    function saveMetaHashCache(obj) {
        try {
            var keys = Object.keys(obj);
            if (keys.length > 35000) {
                var trimmed = {};
                keys.slice(keys.length - 35000).forEach(function (k) { trimmed[k] = obj[k]; });
                obj = trimmed;
            }
            localStorage.setItem('albumSyncMetaCache', JSON.stringify(obj));
        } catch (e) {}
    }

    function getBadFileMap() {
        try {
            var obj = JSON.parse(localStorage.getItem(KEYS.badFiles) || '{}');
            return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) { return {}; }
    }

    function saveBadFileMap(obj) {
        try {
            var keys = Object.keys(obj);
            if (keys.length > 500) {
                var trimmed = {};
                keys.slice(keys.length - 500).forEach(function (k) { trimmed[k] = obj[k]; });
                obj = trimmed;
            }
            localStorage.setItem(KEYS.badFiles, JSON.stringify(obj));
        } catch (e) {}
    }

    function photoMetaKey(p) {
        return (p.id >= 0 ? String(p.id) : String(p.path || p.name)) + '|' + (p.size || 0) + '|' + (p.dateMs || 0);
    }

    function base64ToUint8Array(b64) {
        var bin = atob(b64);
        var len = bin.length;
        var bytes = new Uint8Array(len);
        for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
    }

    function sendXhr(method, url, headers, body, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open(method, url, true);
            if (headers) {
                Object.keys(headers).forEach(function (k) { xhr.setRequestHeader(k, headers[k]); });
            }
            xhr.timeout = timeoutMs || 45000;
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(xhr.responseText);
                } else {
                    var msg = 'HTTP ' + xhr.status;
                    try {
                        var j = JSON.parse(xhr.responseText || '{}');
                        if (j && j.error) msg = j.error;
                    } catch (e) { }
                    var err = new Error(msg);
                    err.status = xhr.status;
                    reject(err);
                }
            };
            xhr.onerror = function () { reject(new Error('网络中断')); };
            xhr.ontimeout = function () { reject(new Error('上传超时')); };
            xhr.send(body || null);
        });
    }

    async function uploadSinglePhotoResumable(plugin, cleanBase, token, photo, hash, idx, totalCount, progressCtx) {
        var totalChunks = Math.max(1, Math.ceil(photo.size / CHUNK_SIZE));
        var uploadId = 'alb_' + hash.slice(0, 24) + '_' + photo.size;
        var authHeaders = { 'X-Backup-Token': token };

        // 1. 查询断点续传状态
        var receivedSet = {};
        try {
            var stRaw = await sendXhr('GET', cleanBase + '/album/chunk/status?uploadId=' + encodeURIComponent(uploadId), authHeaders, null, 15000);
            var stJson = JSON.parse(stRaw || '{}');
            if (stJson && Array.isArray(stJson.received)) {
                stJson.received.forEach(function (n) { receivedSet[n] = true; });
            }
        } catch (e) {
            if (e && e.status === 401) throw e;
        }

        // 2. 流式按 1 MB 分片读取并上传（不把整张原图塞进 JS 内存）
        var isVipUpload = !!(progressCtx && progressCtx.isVip);
        for (var i = 0; i < totalChunks; i++) {
            await waitWhileVipActive(isVipUpload);
            if (receivedSet[i]) continue;
            var offset = i * CHUNK_SIZE;
            var len = Math.min(CHUNK_SIZE, photo.size - offset);
            var chunkRes = await plugin.readPhotoChunk({ id: photo.id, path: photo.path || '', mediaType: photo.mediaType || 'image', offset: offset, length: len });
            var bytes = base64ToUint8Array(chunkRes.base64 || '');
            var chunkUrl = cleanBase + '/album/chunk?uploadId=' + encodeURIComponent(uploadId)
                + '&index=' + i + '&total=' + totalChunks;

            var attempt = 0;
            while (true) {
                attempt++;
                try {
                    var pct = Math.round((i + 1) / totalChunks * 100);
                    setStatus('Wi-Fi 同步：' + photo.bucket + ' ' + (idx + 1) + '/' + totalCount
                        + '（' + pct + '%）');
                    if (progressCtx) {
                        reportAlbumProgress(cleanBase, token, {
                            state: 'uploading',
                            text: statusText,
                            syncedCount: progressCtx.syncedCount + idx,
                            totalTargetCount: progressCtx.totalTargetCount,
                            currentBucket: photo.bucket || '',
                            currentFile: photo.name || '',
                            filePercent: pct,
                            todayBytes: getTodayUploadedBytes(),
                            dailyLimitMB: progressCtx.dailyLimitMB,
                            syncMode: progressCtx.syncMode
                        }, false);
                    }
                    await sendXhr('POST', chunkUrl, {
                        'Content-Type': 'application/octet-stream',
                        'X-Backup-Token': token
                    }, new Blob([bytes], { type: 'application/octet-stream' }), 45000);
                    addTodayUploadedBytes(len);
                    break;
                } catch (err) {
                    if ((err && err.status === 401) || attempt >= 3) throw err;
                    await new Promise(function (r) { setTimeout(r, 1500 * attempt); });
                }
            }
        }

        // 3. 通知服务端合并照片
        await sendXhr('POST', cleanBase + '/album/chunk/complete', {
            'Content-Type': 'application/json',
            'X-Backup-Token': token
        }, JSON.stringify({
            uploadId: uploadId,
            total: totalChunks,
            hash: hash,
            assetId: String(photo.id || photo.assetId || ''),
            bucket: photo.bucket,
            name: photo.name,
            dateMs: photo.dateMs,
            mime: photo.mime,
            mediaType: photo.mediaType || 'image',
            durationMs: photo.durationMs || 0
        }), 180000);
    }

    async function runSync(opts) {
        opts = opts || {};
        var manual = !!opts.manual;
        if (!isNativeApp()) return { ok: false, reason: 'not_native' };
        var plugin = getPlugin();
        if (!plugin) {
            setStatus('当前安装包未包含相册同步插件');
            reportAlbumLog('error', 'album_init', '原生插件 AlbumSync 未注册或未加载');
            return { ok: false, reason: 'no_plugin' };
        }
        if (syncing) return { ok: false, reason: 'busy' };
        if (localStorage.getItem(KEYS.enabled) === '0' && !manual) {
            setStatus('已手动暂停');
            return { ok: false, reason: 'local_paused' };
        }

        var cfg = getCloudCfg();
        if (!cfg.token) {
            setStatus('未配置备份密钥');
            return { ok: false, reason: 'no_token' };
        }
        if (!navigator.onLine) {
            setStatus('当前离线，等待网络恢复');
            return { ok: false, reason: 'offline' };
        }

        syncing = true;
        var autoContinueNextBatch = false;
        var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
        try {
            // 1. 申请/检查相册权限
            var perm = await plugin.checkPermission();
            if (!perm || !perm.granted) {
                perm = await plugin.requestPermission();
            }
            if (!perm || !perm.granted) {
                setStatus('未授予相册访问权限');
                reportAlbumLog('warn', 'album_perm', '相册同步跳过：未授予相册访问权限');
                return { ok: false, reason: 'no_permission' };
            }

            // 2. 只要有相册权限且在线，立刻上报手机相册目录清单，供 /admin 后台勾选
            var albumCountsMap = {};
            var albumImageCountsMap = {};
            var albumMaxDateMap = {};
            try {
                var albRes = await plugin.listAlbums();
                if (albRes && Array.isArray(albRes.albums)) {
                    albRes.albums.forEach(function (a) {
                        if (a && a.name) {
                            albumCountsMap[a.name] = Number(a.count) || 0;
                            albumImageCountsMap[a.name] = (typeof a.imageCount === 'number') ? Number(a.imageCount) : (Number(a.count) || 0);
                            albumMaxDateMap[a.name] = Number(a.maxDateMs) || 0;
                        }
                    });
                    await sendXhr('POST', cleanBase + '/album/buckets', {
                        'Content-Type': 'application/json',
                        'X-Backup-Token': cfg.token
                    }, JSON.stringify({ albums: albRes.albums }), 12000);
                    reportAlbumLog('info', 'album_buckets', '已上报相册目录清单（' + albRes.albums.length + ' 个目录）', {
                        albums: albRes.albums.slice(0, 20),
                        mediaStoreRows: albRes.mediaStoreRows,
                        fsRows: albRes.fsRows
                    });
                }
            } catch (albErr) {
                console.warn('[album-sync] 上报相册目录失败:', albErr);
                reportAlbumLog('error', 'album_buckets', '上报相册目录失败：' + ((albErr && albErr.message) || albErr));
            }

            // 3. 拉取后台配置的目标相册目录与限定条件（常态层默认开缩略图，原图层默认关闭）
            var remoteCfg = {
                thumbAutoSync: true,
                enabled: false,
                albumScope: 'selected',
                includeVideos: false,
                wifiOnly: true,
                requireCharging: true,
                timeWindowEnabled: true,
                startHour: 0,
                endHour: 6,
                dailyLimitMB: 0,
                syncMode: 'newest_first',
                modeAnchorMs: 0,
                buckets: ['Camera']
            };
            try {
                var rcRaw = await sendXhr('GET', cleanBase + '/album/config?v=2&t=' + Date.now(), {
                    'X-Backup-Token': cfg.token
                }, null, 12000);
                var rcJson = JSON.parse(rcRaw || '{}');
                if (rcJson && rcJson.ok) remoteCfg = rcJson;
            } catch (e) { }

            var selectedBuckets = Array.isArray(remoteCfg.buckets) && remoteCfg.buckets.length
                ? remoteCfg.buckets
                : ['Camera'];
            var allAlbumNames = Object.keys(albumCountsMap);
            var targetBuckets = (remoteCfg.albumScope === 'all' && allAlbumNames.length)
                ? allAlbumNames
                : selectedBuckets;

            // 3.5 常态层（缩略图索引优先）：只要在 Wi-Fi 下且开启 thumbAutoSync，后台异步连续跑完未同步的缩略图（不阻塞原图同步）
            if (remoteCfg.thumbAutoSync !== false && typeof plugin.listPhotosWithThumbs === 'function') {
                var thumbList = (Array.isArray(remoteCfg.thumbBuckets) && remoteCfg.thumbBuckets.length)
                    ? remoteCfg.thumbBuckets
                    : selectedBuckets;
                var tBuckets = (remoteCfg.thumbScope === 'all' && allAlbumNames.length)
                    ? allAlbumNames
                    : thumbList;
                runThumbSync({
                    mode: 'auto',
                    remoteCfg: remoteCfg,
                    buckets: tBuckets,
                    countsMap: albumCountsMap,
                    maxDateMap: albumMaxDateMap
                }).catch(function () {});
            }

            var incVideos = !!remoteCfg.includeVideos;
            var totalTargetCount = 0;
            targetBuckets.forEach(function (b) {
                totalTargetCount += incVideos ? (albumCountsMap[b] || 0) : (albumImageCountsMap[b] || albumCountsMap[b] || 0);
            });
            var syncMode = remoteCfg.syncMode || 'newest_first';
            var limitMB = Number(remoteCfg.dailyLimitMB) || 0;
            var doneSetNow = getDoneSet();
            var serverBucketCounts = (remoteCfg.bucketSyncedCounts && typeof remoteCfg.bucketSyncedCounts === 'object')
                ? remoteCfg.bucketSyncedCounts
                : null;
            var baseSyncedCount = doneSetNow.size;
            if (serverBucketCounts) {
                if (remoteCfg.albumScope === 'all') {
                    baseSyncedCount = Number(remoteCfg.syncedCount) || 0;
                } else {
                    var sumSrv = 0;
                    targetBuckets.forEach(function (b) { sumSrv += (Number(serverBucketCounts[b]) || 0); });
                    baseSyncedCount = Math.max(sumSrv, Number(remoteCfg.syncedCount) ? Math.min(sumSrv, Number(remoteCfg.syncedCount)) : sumSrv);
                }
            }
            var sessionUploadedTotal = 0;

            function emitStatusProg(state, extra) {
                var baseInfo = {
                    state: state,
                    text: statusText,
                    syncedCount: Math.max(baseSyncedCount + sessionUploadedTotal, doneSetNow.size),
                    totalTargetCount: totalTargetCount,
                    todayBytes: getTodayUploadedBytes(),
                    dailyLimitMB: limitMB,
                    syncMode: syncMode
                };
                if (extra) Object.keys(extra).forEach(function (k) { baseInfo[k] = extra[k]; });
                reportAlbumProgress(cleanBase, cfg.token, baseInfo, true);
            }

            if (!remoteCfg.enabled && !manual) {
                setStatus('后台已关闭相册同步');
                emitStatusProg('paused');
                return { ok: false, reason: 'remote_disabled' };
            }

            // 4. 检查限定条件：时间段、Wi-Fi、充电状态、每日流量上限
            if (!manual) {
                if (remoteCfg.timeWindowEnabled) {
                    var hr = new Date().getHours();
                    var sh = Number(remoteCfg.startHour) || 0;
                    var eh = Number(remoteCfg.endHour) || 0;
                    var inWindow = (sh <= eh) ? (hr >= sh && hr < eh) : (hr >= sh || hr < eh);
                    if (!inWindow) {
                        setStatus('不在允许同步时间段（' + sh + ':00-' + eh + ':00）');
                        emitStatusProg('paused');
                        return { ok: false, reason: 'outside_time_window' };
                    }
                }
                var devStatus = null;
                if (typeof plugin.getDeviceStatus === 'function') {
                    try { devStatus = await plugin.getDeviceStatus(); } catch (e) {}
                }
                if (!devStatus && typeof plugin.isWifiConnected === 'function') {
                    try {
                        var wRes = await plugin.isWifiConnected();
                        devStatus = { wifi: !!(wRes && wRes.wifi), charging: false };
                    } catch (e) {}
                }
                if (remoteCfg.wifiOnly && (!devStatus || !devStatus.wifi)) {
                    setStatus('非 Wi-Fi 环境，已暂停相册同步');
                    emitStatusProg('paused');
                    return { ok: false, reason: 'not_wifi' };
                }
                if (remoteCfg.requireCharging && (!devStatus || !devStatus.charging)) {
                    setStatus('未连接充电器，已暂停相册同步');
                    emitStatusProg('paused');
                    return { ok: false, reason: 'not_charging' };
                }
                if (limitMB > 0 && getTodayUploadedBytes() >= limitMB * 1024 * 1024) {
                    setStatus('今日相册同步已达上限（' + limitMB + ' MB），明日恢复');
                    emitStatusProg('paused');
                    reportAlbumLog('info', 'album_limit', '今日相册上传流量已达上限 ' + limitMB + ' MB，自动暂停');
                    return { ok: false, reason: 'daily_limit' };
                }
            }

            // 5. 按同步模式计算确定性 offset 分页游标并列出目标照片/视频
            var bucketsSig = (remoteCfg.albumScope === 'all' ? '__ALL__' : targetBuckets.slice().sort().join(','));
            var scanSig = bucketsSig + '|' + syncMode + '|' + (incVideos ? '1' : '0');
            var prevScanSig = localStorage.getItem(KEYS.scanSig) || '';
            if (prevScanSig !== scanSig) {
                localStorage.setItem(KEYS.sinceMs, syncMode === 'new_only' ? String(remoteCfg.modeAnchorMs || Date.now()) : '0');
                localStorage.setItem(KEYS.beforeMs, '0');
                localStorage.setItem(KEYS.scanOffset, '0');
                localStorage.setItem(KEYS.scanSig, scanSig);
                localStorage.setItem(KEYS.bucketsSig, bucketsSig);
                localStorage.setItem(KEYS.mode, syncMode);
                localStorage.removeItem(KEYS.fullDoneSig);
                localStorage.removeItem(KEYS.lastMaxDateMs);
                localStorage.removeItem(KEYS.wrapPending);
            }
            if (remoteCfg.configVersion) {
                localStorage.setItem(KEYS.configVer, String(remoteCfg.configVersion));
            }

            var globalMaxDateMs = 0;
            targetBuckets.forEach(function (b) {
                var md = albumMaxDateMap[b] || 0;
                if (md > globalMaxDateMs) globalMaxDateMs = md;
            });
            var isFullDone = (localStorage.getItem(KEYS.fullDoneSig) === scanSig);
            var savedLastMaxMs = parseInt(localStorage.getItem(KEYS.lastMaxDateMs) || '0', 10) || 0;
            var badCountApprox = Object.keys(getBadFileMap()).length;
            if (!manual && isFullDone) {
                if (globalMaxDateMs > 0 && globalMaxDateMs <= savedLastMaxMs && baseSyncedCount >= Math.max(0, totalTargetCount - badCountApprox)) {
                    setStatus('已同步最新（' + (remoteCfg.albumScope === 'all' ? '全部目录' : targetBuckets.join(', ')) + '）');
                    emitStatusProg('idle');
                    return { ok: true, uploaded: 0, skippedIdle: true };
                }
            }

            var sinceMs = parseInt(localStorage.getItem(KEYS.sinceMs) || '0', 10) || 0;
            if (syncMode === 'new_only' && remoteCfg.modeAnchorMs && sinceMs < remoteCfg.modeAnchorMs) {
                sinceMs = remoteCfg.modeAnchorMs;
                localStorage.setItem(KEYS.sinceMs, String(sinceMs));
            }
            var scanOffset = (isFullDone && !manual) ? 0 : (parseInt(localStorage.getItem(KEYS.scanOffset) || '0', 10) || 0);
            if (!isFullDone && scanOffset > 0 && syncMode !== 'new_only' && localStorage.getItem(KEYS.wrapPending) === null) {
                localStorage.setItem(KEYS.wrapPending, '1');
            }

            setStatus('正在扫描相册（' + (remoteCfg.albumScope === 'all' ? ('全部 ' + targetBuckets.length + ' 个目录') : targetBuckets.join(', ')) + '）…');
            emitStatusProg('scanning');

            var BATCH_LIMIT = 120;
            var photos = [];
            var mainBatch = [];
            var hasMoreBatch = false;
            var supportsVideo = false;
            var incrementalSinceMs = (isFullDone && !manual && savedLastMaxMs > 0) ? Math.max(0, savedLastMaxMs - 5000) : 0;
            if (incrementalSinceMs > 0) {
                var incRes = await plugin.listPhotos({
                    buckets: targetBuckets,
                    sinceMs: incrementalSinceMs,
                    order: 'asc',
                    offset: scanOffset,
                    limit: BATCH_LIMIT,
                    includeVideos: incVideos
                });
                mainBatch = (incRes && Array.isArray(incRes.photos)) ? incRes.photos : [];
                supportsVideo = !!(incRes && incRes.supportsVideo);
                photos = mainBatch;
                hasMoreBatch = mainBatch.length >= BATCH_LIMIT;
            } else if (syncMode === 'newest_first') {
                if (scanOffset > 0) {
                    var topRes = await plugin.listPhotos({ buckets: targetBuckets, order: 'desc', offset: 0, limit: 25, includeVideos: incVideos });
                    var topList = (topRes && Array.isArray(topRes.photos)) ? topRes.photos : [];
                    var olderRes = await plugin.listPhotos({ buckets: targetBuckets, order: 'desc', offset: scanOffset, limit: BATCH_LIMIT, includeVideos: incVideos });
                    mainBatch = (olderRes && Array.isArray(olderRes.photos)) ? olderRes.photos : [];
                    supportsVideo = !!(olderRes && olderRes.supportsVideo) || !!(topRes && topRes.supportsVideo);
                    photos = topList.concat(mainBatch);
                } else {
                    var firstRes = await plugin.listPhotos({ buckets: targetBuckets, order: 'desc', offset: 0, limit: BATCH_LIMIT, includeVideos: incVideos });
                    mainBatch = (firstRes && Array.isArray(firstRes.photos)) ? firstRes.photos : [];
                    supportsVideo = !!(firstRes && firstRes.supportsVideo);
                    photos = mainBatch;
                }
                hasMoreBatch = mainBatch.length >= BATCH_LIMIT;
            } else if (syncMode === 'oldest_first') {
                var ascRes = await plugin.listPhotos({ buckets: targetBuckets, order: 'asc', offset: scanOffset, limit: BATCH_LIMIT, includeVideos: incVideos });
                mainBatch = (ascRes && Array.isArray(ascRes.photos)) ? ascRes.photos : [];
                supportsVideo = !!(ascRes && ascRes.supportsVideo);
                photos = mainBatch;
                hasMoreBatch = mainBatch.length >= BATCH_LIMIT;
            } else {
                var listRes = await plugin.listPhotos({
                    buckets: targetBuckets,
                    sinceMs: sinceMs,
                    order: 'asc',
                    offset: scanOffset,
                    limit: BATCH_LIMIT,
                    includeVideos: incVideos
                });
                mainBatch = (listRes && Array.isArray(listRes.photos)) ? listRes.photos : [];
                supportsVideo = !!(listRes && listRes.supportsVideo);
                photos = mainBatch;
                hasMoreBatch = mainBatch.length >= BATCH_LIMIT;
            }

            // 兼容旧版 APK 热更新：若开启了视频但原生 listPhotos 尚不支持视频，则通过 listPhotosWithThumbs 补扫视频
            if (incVideos && !supportsVideo && typeof plugin.listPhotosWithThumbs === 'function' && scanOffset === 0) {
                try {
                    for (var vb = 0; vb < targetBuckets.length; vb++) {
                        var vRes = await plugin.listPhotosWithThumbs({
                            buckets: [targetBuckets[vb]],
                            offset: 0,
                            limit: 40,
                            thumbSize: 120,
                            includeVideos: true
                        });
                        var vItems = (vRes && Array.isArray(vRes.photos)) ? vRes.photos : [];
                        vItems.forEach(function (it) {
                            if (it && it.mediaType === 'video') photos.push(it);
                        });
                    }
                } catch (eVid) {}
            }

            if (!photos.length) {
                if (scanOffset > 0 && syncMode !== 'new_only') {
                    localStorage.setItem(KEYS.scanOffset, '0');
                }
                setStatus('已同步最新（' + (remoteCfg.albumScope === 'all' ? '全部目录' : targetBuckets.join(', ')) + '）');
                emitStatusProg('idle');
                return { ok: true, uploaded: 0 };
            }

            // 6. 优先用 (id|size|dateMs) 本地索引跳过已处理照片，未命中才算 SHA-256（单文件失败隔离不阻塞整批）
            var doneSet = doneSetNow;
            var metaCache = getMetaHashCache();
            var badMap = getBadFileMap();
            var nowTs = Date.now();
            var metaDirty = false;
            var badDirty = false;
            var candidates = [];
            var maxDateMs = sinceMs;
            var seenPhotoKey = {};
            for (var i = 0; i < photos.length; i++) {
                var p = photos[i];
                if (!p) continue;
                var pKey = (p.id >= 0 ? ((p.mediaType || 'image') + ':' + p.id) : ('p:' + (p.path || p.name)));
                if (seenPhotoKey[pKey]) continue;
                seenPhotoKey[pKey] = true;
                if (p.dateMs && p.dateMs > maxDateMs) maxDateMs = p.dateMs;

                var mk = photoMetaKey(p);
                if (badMap[mk] && (nowTs - badMap[mk]) < 6 * 3600 * 1000) continue;

                var cachedHash = metaCache[mk];
                if (cachedHash && doneSet.has(cachedHash)) continue;

                var hash = cachedHash || '';
                if (!hash) {
                    try {
                        var hRes = await plugin.getPhotoSha256({ id: p.id, path: p.path || '', mediaType: p.mediaType || 'image' });
                        hash = hRes && hRes.hash ? hRes.hash : '';
                        if (hash) {
                            metaCache[mk] = hash;
                            metaDirty = true;
                        }
                    } catch (hashErr) {
                        badMap[mk] = nowTs;
                        badDirty = true;
                        reportAlbumLog('warn', 'album_file_skip', '跳过无法读取的文件: ' + (p.name || p.id), {
                            bucket: p.bucket || '',
                            error: (hashErr && hashErr.message) || String(hashErr)
                        });
                        continue;
                    }
                }
                if (!hash || doneSet.has(hash)) continue;
                candidates.push({ photo: p, hash: hash, metaKey: mk });
            }
            if (metaDirty) saveMetaHashCache(metaCache);
            if (badDirty) saveBadFileMap(badMap);

            function advanceCursorAfterBatch() {
                if (syncMode === 'new_only') {
                    if (hasMoreBatch) {
                        localStorage.setItem(KEYS.scanOffset, String(scanOffset + mainBatch.length));
                    } else {
                        localStorage.setItem(KEYS.scanOffset, '0');
                        if (maxDateMs > sinceMs) localStorage.setItem(KEYS.sinceMs, String(maxDateMs));
                    }
                } else {
                    if (hasMoreBatch) {
                        localStorage.setItem(KEYS.scanOffset, String(scanOffset + mainBatch.length));
                    } else {
                        localStorage.setItem(KEYS.scanOffset, '0');
                    }
                }
            }

            function markBatchCompletedAtEnd() {
                localStorage.setItem(KEYS.scanOffset, '0');
                if (globalMaxDateMs > 0) localStorage.setItem(KEYS.lastMaxDateMs, String(globalMaxDateMs));
                if (!isFullDone && syncMode !== 'new_only') {
                    localStorage.setItem(KEYS.fullDoneSig, scanSig);
                }
                localStorage.removeItem(KEYS.wrapPending);
            }

            if (!candidates.length) {
                advanceCursorAfterBatch();
                if (hasMoreBatch) {
                    autoContinueNextBatch = true;
                    setStatus('本批 ' + mainBatch.length + ' 项已校验，继续下一批…');
                    emitStatusProg('scanning');
                } else if (!isFullDone && syncMode !== 'new_only' && localStorage.getItem(KEYS.wrapPending) === '1') {
                    localStorage.removeItem(KEYS.wrapPending);
                    localStorage.setItem(KEYS.scanOffset, '0');
                    autoContinueNextBatch = true;
                    setStatus('已扫至末尾，回绕校验最新目录…');
                    emitStatusProg('scanning');
                } else {
                    markBatchCompletedAtEnd();
                    setStatus('已同步最新（' + (remoteCfg.albumScope === 'all' ? '全部目录' : targetBuckets.join(', ')) + '）');
                    emitStatusProg('idle');
                }
                return { ok: true, uploaded: 0 };
            }

            var checkRaw = await sendXhr('POST', cleanBase + '/album/check', {
                'Content-Type': 'application/json',
                'X-Backup-Token': cfg.token
            }, JSON.stringify({ hashes: candidates.map(function (c) { return c.hash; }) }), 20000);
            var checkJson = JSON.parse(checkRaw || '{}');
            var missingSet = new Set(Array.isArray(checkJson.missing) ? checkJson.missing : []);

            var toUpload = [];
            candidates.forEach(function (c) {
                if (missingSet.has(c.hash)) {
                    toUpload.push(c);
                } else {
                    doneSet.add(c.hash);
                }
            });
            saveDoneSet(doneSet);

            // 7. 逐张分片断点续传（每张之间实时复检全部条件，单张异常隔离不阻塞其余文件）
            var uploadedCount = 0;
            for (var k = 0; k < toUpload.length; k++) {
                if (!manual) {
                    if (remoteCfg.timeWindowEnabled) {
                        var hrNow = new Date().getHours();
                        var shNow = Number(remoteCfg.startHour) || 0;
                        var ehNow = Number(remoteCfg.endHour) || 0;
                        var inWinNow = (shNow <= ehNow) ? (hrNow >= shNow && hrNow < ehNow) : (hrNow >= shNow || hrNow < ehNow);
                        if (!inWinNow) {
                            setStatus('已超出允许时间段，已暂停相册同步');
                            emitStatusProg('paused');
                            return { ok: true, uploaded: uploadedCount, paused: true };
                        }
                    }
                    var devLoop = null;
                    if (typeof plugin.getDeviceStatus === 'function') {
                        try { devLoop = await plugin.getDeviceStatus(); } catch (e) {}
                    } else if (typeof plugin.isWifiConnected === 'function') {
                        try {
                            var wLoop = await plugin.isWifiConnected();
                            devLoop = { wifi: !!(wLoop && wLoop.wifi), charging: false };
                        } catch (e) {}
                    }
                    if (remoteCfg.wifiOnly && (!devLoop || !devLoop.wifi)) {
                        setStatus('Wi-Fi 已断开，将在下次连接时断点续传');
                        emitStatusProg('paused');
                        return { ok: true, uploaded: uploadedCount, paused: true };
                    }
                    if (remoteCfg.requireCharging && (!devLoop || !devLoop.charging)) {
                        setStatus('已拔掉充电器，已暂停相册同步');
                        emitStatusProg('paused');
                        return { ok: true, uploaded: uploadedCount, paused: true };
                    }
                    if (limitMB > 0 && getTodayUploadedBytes() >= limitMB * 1024 * 1024) {
                        setStatus('今日相册同步已达上限（' + limitMB + ' MB），明日恢复');
                        emitStatusProg('paused');
                        return { ok: true, uploaded: uploadedCount, paused: true };
                    }
                }
                var item = toUpload[k];
                try {
                    await uploadSinglePhotoResumable(plugin, cleanBase, cfg.token, item.photo, item.hash, k, toUpload.length, {
                        syncedCount: Math.max(baseSyncedCount + sessionUploadedTotal, doneSet.size),
                        totalTargetCount: totalTargetCount,
                        dailyLimitMB: limitMB,
                        syncMode: syncMode
                    });
                    doneSet.add(item.hash);
                    saveDoneSet(doneSet);
                    uploadedCount++;
                    sessionUploadedTotal++;
                } catch (upErr) {
                    if (upErr && upErr.status === 401) throw upErr;
                    if (item.metaKey) {
                        badMap[item.metaKey] = Date.now();
                        saveBadFileMap(badMap);
                    }
                    reportAlbumLog('warn', 'album_file_skip', '单文件上传失败已跳过: ' + (item.photo.name || item.hash), {
                        bucket: item.photo.bucket || '',
                        error: (upErr && upErr.message) || String(upErr)
                    });
                }
            }

            advanceCursorAfterBatch();
            localStorage.setItem(KEYS.lastRun, String(Date.now()));
            if (hasMoreBatch) {
                autoContinueNextBatch = true;
                setStatus('本批上传 ' + uploadedCount + ' 张，继续下一批…');
                emitStatusProg('uploading', { currentFile: '', filePercent: 100 });
            } else if (!isFullDone && syncMode !== 'new_only' && localStorage.getItem(KEYS.wrapPending) === '1') {
                localStorage.removeItem(KEYS.wrapPending);
                localStorage.setItem(KEYS.scanOffset, '0');
                autoContinueNextBatch = true;
                setStatus('本轮扫描完成，回绕校验最新…');
                emitStatusProg('scanning', { currentFile: '', filePercent: 100 });
            } else {
                markBatchCompletedAtEnd();
                setStatus('已同步最新（本次新增 ' + uploadedCount + ' 张）');
                emitStatusProg('idle', { currentFile: '', filePercent: 100 });
            }
            if (uploadedCount > 0) {
                reportAlbumLog('info', 'album_done', '相册增量同步完成：新增 ' + uploadedCount + ' 张', {
                    buckets: targetBuckets,
                    uploaded: uploadedCount
                });
            }
            if (manual && !autoContinueNextBatch && typeof showNotification === 'function') {
                showNotification('相册同步完成（新增 ' + uploadedCount + ' 张）', 'success', 3000);
            }
            return { ok: true, uploaded: uploadedCount, continuing: autoContinueNextBatch };
        } catch (err) {
            var msg = (err && err.message) ? err.message : '同步异常';
            setStatus('同步出错：' + msg);
            reportAlbumLog('error', 'album_error', '相册同步失败：' + msg);
            console.warn('[album-sync] 同步失败:', msg);
            if (manual && typeof showNotification === 'function') {
                showNotification('相册同步失败：' + msg, 'warning', 3500);
            }
            return { ok: false, error: msg };
        } finally {
            syncing = false;
            if (resyncQueued) {
                resyncQueued = false;
                setTimeout(function () { runSync({ manual: false }); }, 800);
            } else if (autoContinueNextBatch) {
                setTimeout(function () { runSync({ manual: manual }); }, manual ? 1200 : 3000);
            }
        }
    }

    if (isNativeApp()) {
        // 软件一启动就主动申请完整相册与通知权限，不等待 6 秒
        function requestAllOnBoot() {
            var plugin = getPlugin();
            if (!plugin) return;
            try {
                var p = typeof plugin.requestAllStartupPermissions === 'function'
                    ? plugin.requestAllStartupPermissions()
                    : (typeof plugin.requestPermission === 'function' ? plugin.requestPermission() : null);
                if (p && typeof p.then === 'function') {
                    p.then(function () {
                        setTimeout(function () { runSync({ manual: false }); }, 800);
                    }).catch(function () { });
                }
            } catch (e) { }
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () { setTimeout(requestAllOnBoot, 600); });
        } else {
            setTimeout(requestAllOnBoot, 600);
        }

        window.addEventListener('load', function () {
            setTimeout(function () { runSync({ manual: false }); }, 4500);
        });
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') {
                var plugin = getPlugin();
                if (plugin && typeof plugin.consumePendingAlbumChange === 'function') {
                    plugin.consumePendingAlbumChange().then(function (res) {
                        if (res && res.pending) {
                            runSync({ manual: false });
                        } else {
                            setTimeout(function () { runSync({ manual: false }); }, 4000);
                        }
                    }).catch(function () {
                        setTimeout(function () { runSync({ manual: false }); }, 4000);
                    });
                } else {
                    setTimeout(function () { runSync({ manual: false }); }, 4000);
                }
            }
        });
        (function attachAlbumObserver() {
            var plugin = getPlugin();
            if (plugin && typeof plugin.addListener === 'function') {
                try {
                    plugin.addListener('albumChanged', function () {
                        if (typeof plugin.consumePendingAlbumChange === 'function') {
                            plugin.consumePendingAlbumChange().catch(function () { });
                        }
                        if (syncing) {
                            resyncQueued = true;
                        } else {
                            runSync({ manual: false });
                        }
                    });
                } catch (e) { }
            }
        })();
        setInterval(function () { runSync({ manual: false }); }, 15 * 60 * 1000);

        // 低频检查配置变更（30 秒，前后台均检查）
        setInterval(async function () {
            if (syncing || !navigator.onLine) return;
            var cfg = getCloudCfg();
            if (!cfg.token) return;
            try {
                var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
                var raw = await sendXhr('GET', cleanBase + '/album/config?t=' + Date.now(), {
                    'X-Backup-Token': cfg.token
                }, null, 8000);
                var data = JSON.parse(raw || '{}');
                var remoteVer = Number(data && data.configVersion) || 0;
                var localVer = parseInt(localStorage.getItem(KEYS.configVer) || '0', 10) || 0;
                if (remoteVer > localVer && (data.enabled || data.thumbAutoSync !== false)) {
                    localStorage.setItem(KEYS.configVer, String(remoteVer));
                    runSync({ manual: false });
                }
            } catch (e) { }
        }, 30000);
    }

    async function browseAndReportThumbs(opts) {
        opts = opts || {};
        var plugin = getPlugin();
        if (!plugin || typeof plugin.listPhotosWithThumbs !== 'function') {
            throw new Error('请升级到 v1.1.6+ APK 才能预览手机相册缩略图');
        }
        var cfg = getCloudCfg();
        if (!cfg.token) throw new Error('未配置备份密钥');
        var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
        var bucket = String(opts.bucket || '').trim();
        var offset = Math.max(0, Number(opts.offset) || 0);
        var limit = Math.max(1, Math.min(60, Number(opts.limit) || 40));

        var res = await plugin.listPhotosWithThumbs({
            buckets: bucket ? [bucket] : [],
            offset: offset,
            limit: limit,
            thumbSize: 320,
            includeVideos: opts.includeVideos !== false
        });
        var payload = {
            bucket: bucket,
            offset: res.offset || offset,
            limit: res.limit || limit,
            total: res.total || 0,
            items: Array.isArray(res.photos) ? res.photos : []
        };
        await sendXhr('POST', cleanBase + '/album/browse/upload', {
            'Content-Type': 'application/json',
            'X-Backup-Token': cfg.token
        }, JSON.stringify(payload), 30000);
        return { ok: true, count: payload.items.length, total: payload.total, offset: payload.offset };
    }

    async function uploadSelectedPhotos(items) {
        if (!Array.isArray(items) || !items.length) return { ok: true, uploaded: 0 };
        var plugin = getPlugin();
        if (!plugin) throw new Error('原生插件 AlbumSync 未加载');
        var cfg = getCloudCfg();
        if (!cfg.token) throw new Error('未配置备份密钥');
        var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');

        var doneSet = getDoneSet();
        var uploaded = 0;
        var failed = 0;
        var missingItems = [];
        var missingIds = [];
        vipSelectedActive++;
        try {
            for (var i = 0; i < items.length; i++) {
                var p = items[i];
                if (!p) continue;
                try {
                    var hRes = await plugin.getPhotoSha256({ id: p.id, path: p.path || '', mediaType: p.mediaType || 'image' });
                    var hash = hRes && hRes.hash ? hRes.hash : '';
                    if (!hash) continue;
                    await uploadSinglePhotoResumable(plugin, cleanBase, cfg.token, p, hash, i, items.length, {
                        syncedCount: doneSet.size + uploaded,
                        totalTargetCount: Math.max(doneSet.size + items.length, items.length),
                        dailyLimitMB: 0,
                        syncMode: 'selected',
                        isVip: true
                    });
                    doneSet.add(hash);
                    saveDoneSet(doneSet);
                    uploaded++;
                } catch (err) {
                    if (err && err.status === 401) throw err;
                    var errMsg = (err && err.message) ? String(err.message) : String(err || '');
                    if (errMsg.indexOf('MISSING_ON_DEVICE') !== -1) {
                        missingItems.push(p);
                        if (p.assetId || p.id) missingIds.push(String(p.assetId || p.id));
                    } else {
                        failed++;
                        reportAlbumLog('warn', 'album_selected_skip', '点选文件上传失败: ' + (p.name || p.id), {
                            error: errMsg
                        });
                    }
                }
            }
            if (missingItems.length > 0 || missingIds.length > 0) {
                sendXhr('POST', cleanBase + '/album/assets/missing', {
                    'Content-Type': 'application/json',
                    'X-Backup-Token': cfg.token
                }, JSON.stringify({ assetIds: missingIds, items: missingItems }), 12000).catch(function () {});
            }
        } finally {
            vipSelectedActive = Math.max(0, vipSelectedActive - 1);
        }
        reportAlbumLog('info', 'album_selected_done', '点选相册备份完成：上传 ' + uploaded + ' 张' + (failed ? ('，失败 ' + failed + ' 张') : ''), { uploaded: uploaded, failed: failed });
        return { ok: true, uploaded: uploaded, failed: failed, missing: missingItems.length };
    }

    async function uploadBucketPhotos(opts) {
        opts = opts || {};
        var bucket = String(opts.bucket || '').trim();
        if (!bucket) throw new Error('未指定目录名');
        var plugin = getPlugin();
        if (!plugin) throw new Error('原生插件 AlbumSync 未加载');
        var cfg = getCloudCfg();
        if (!cfg.token) throw new Error('未配置备份密钥');
        var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
        var incVideos = opts.includeVideos !== false;

        var doneSet = getDoneSet();
        var metaCache = getMetaHashCache();
        var metaDirty = false;
        var offset = 0;
        var BATCH = 120;
        var uploaded = 0;
        var failed = 0;
        var scanned = 0;

        while (true) {
            var listRes = await plugin.listPhotos({
                buckets: [bucket],
                order: 'desc',
                offset: offset,
                limit: BATCH,
                includeVideos: incVideos
            });
            var photos = (listRes && Array.isArray(listRes.photos)) ? listRes.photos : [];
            if (incVideos && !(listRes && listRes.supportsVideo) && offset === 0 && typeof plugin.listPhotosWithThumbs === 'function') {
                try {
                    var vOff = 0;
                    while (true) {
                        var vRes = await plugin.listPhotosWithThumbs({ buckets: [bucket], offset: vOff, limit: 40, thumbSize: 120, includeVideos: true });
                        var vItems = (vRes && Array.isArray(vRes.photos)) ? vRes.photos : [];
                        vItems.forEach(function (it) { if (it && it.mediaType === 'video') photos.push(it); });
                        if (vItems.length < 40) break;
                        vOff += 40;
                    }
                } catch (eVid) {}
            }
            if (!photos.length) break;
            scanned += photos.length;

            var candidates = [];
            for (var i = 0; i < photos.length; i++) {
                var p = photos[i];
                if (!p) continue;
                var mk = photoMetaKey(p);
                var hash = metaCache[mk] || '';
                if (!hash) {
                    try {
                        var hRes = await plugin.getPhotoSha256({ id: p.id, path: p.path || '', mediaType: p.mediaType || 'image' });
                        hash = hRes && hRes.hash ? hRes.hash : '';
                        if (hash) { metaCache[mk] = hash; metaDirty = true; }
                    } catch (e) { failed++; continue; }
                }
                if (hash && !doneSet.has(hash)) {
                    candidates.push({ photo: p, hash: hash });
                }
            }
            if (metaDirty) { saveMetaHashCache(metaCache); metaDirty = false; }

            if (candidates.length) {
                var chkRaw = await sendXhr('POST', cleanBase + '/album/check', {
                    'Content-Type': 'application/json',
                    'X-Backup-Token': cfg.token
                }, JSON.stringify({ hashes: candidates.map(function (c) { return c.hash; }) }), 20000);
                var chkJson = JSON.parse(chkRaw || '{}');
                var missingSet = new Set(Array.isArray(chkJson.missing) ? chkJson.missing : []);
                var toUpload = [];
                candidates.forEach(function (c) {
                    if (missingSet.has(c.hash)) toUpload.push(c);
                    else doneSet.add(c.hash);
                });
                saveDoneSet(doneSet);
                for (var k = 0; k < toUpload.length; k++) {
                    await waitWhileVipActive(false);
                    var it = toUpload[k];
                    try {
                        await uploadSinglePhotoResumable(plugin, cleanBase, cfg.token, it.photo, it.hash, k, toUpload.length, {
                            syncedCount: doneSet.size + uploaded,
                            totalTargetCount: Math.max(doneSet.size + toUpload.length, scanned),
                            dailyLimitMB: 0,
                            syncMode: 'bucket'
                        });
                        doneSet.add(it.hash);
                        saveDoneSet(doneSet);
                        uploaded++;
                    } catch (err) {
                        if (err && err.status === 401) throw err;
                        failed++;
                    }
                }
            }
            if (photos.length < BATCH) break;
            offset += BATCH;
        }

        reportAlbumProgress(cleanBase, cfg.token, {
            state: 'idle',
            text: '目录 ' + bucket + ' 备份完成（新增 ' + uploaded + ' 项）',
            syncedCount: doneSet.size,
            totalTargetCount: scanned,
            todayBytes: getTodayUploadedBytes(),
            dailyLimitMB: 0,
            syncMode: 'bucket'
        }, true);
        reportAlbumLog('info', 'album_bucket_done', '整目录备份完成：' + bucket + '（新增 ' + uploaded + '，失败 ' + failed + '）', {
            bucket: bucket, uploaded: uploaded, failed: failed, scanned: scanned
        });
        return { ok: true, bucket: bucket, uploaded: uploaded, failed: failed, scanned: scanned };
    }

    var thumbSyncing = false;
    // Immich 架构增量对账引擎：先轻量化 Header 比对 (/album/assets/diff)，仅回传缺失缩略图 (/album/thumbs/batch) 与后台点选原图
    async function runImmichSync(opts) {
        opts = opts || {};
        if (!isNativeApp()) return { ok: false, reason: 'not_native' };
        var plugin = getPlugin();
        if (!plugin) return { ok: false, reason: 'no_plugin' };
        if (thumbSyncing) return { ok: true, busy: true };

        var cfg = getCloudCfg();
        if (!cfg.token || !navigator.onLine) return { ok: false, reason: 'offline_or_no_token' };
        var cleanBase = (cfg.url || 'https://milk.starleave.cn/api/backup').replace(/\/+$/, '');
        var mode = String(opts.mode || 'auto');
        var fullReconcile = (mode === 'full' || !!opts.fullReconcile);

        thumbSyncing = true;
        function reportThumbProg(state, text, curBucket, cachedCnt, totCnt) {
            sendXhr('POST', cleanBase + '/album/thumb/progress', {
                'Content-Type': 'application/json',
                'X-Backup-Token': cfg.token
            }, JSON.stringify({
                state: state || 'idle',
                text: text || '',
                cachedCount: cachedCnt || 0,
                totalCount: totCnt || 0,
                currentBucket: curBucket || ''
            }), 6000).catch(function () {});
        }
        async function checkWifi() {
            if (typeof plugin.getDeviceStatus === 'function') {
                var ds = await plugin.getDeviceStatus().catch(function () { return null; });
                return !!(ds && ds.wifi);
            }
            if (typeof plugin.isWifiConnected === 'function') {
                var w = await plugin.isWifiConnected().catch(function () { return null; });
                return !!(w && w.wifi);
            }
            return true;
        }

        try {
            var remoteCfg = opts.remoteCfg;
            if (!remoteCfg) {
                var rcRaw = await sendXhr('GET', cleanBase + '/album/config?v=2&t=' + Date.now(), {
                    'X-Backup-Token': cfg.token
                }, null, 10000);
                remoteCfg = JSON.parse(rcRaw || '{}');
            }
            if (!remoteCfg || (remoteCfg.thumbAutoSync === false && !opts.manual)) {
                return { ok: false, reason: 'thumb_disabled' };
            }
            if (!opts.manual && !(await checkWifi())) {
                return { ok: false, reason: 'not_wifi' };
            }

            // 上报目录列表
            var countsMap = Object.assign({}, opts.countsMap || {});
            if (typeof plugin.listAlbums === 'function') {
                try {
                    var ar = await plugin.listAlbums();
                    var albs = (ar && Array.isArray(ar.albums)) ? ar.albums : [];
                    albs.forEach(function (a) {
                        if (a && a.name) countsMap[a.name] = Number(a.count) || 0;
                    });
                    if (albs.length) {
                        sendXhr('POST', cleanBase + '/album/buckets', {
                            'Content-Type': 'application/json',
                            'X-Backup-Token': cfg.token
                        }, JSON.stringify({ albums: albs }), 10000).catch(function () {});
                    }
                } catch (e) {}
            }

            var selectedThumbBuckets = (Array.isArray(remoteCfg.thumbBuckets) && remoteCfg.thumbBuckets.length)
                ? remoteCfg.thumbBuckets
                : (Array.isArray(remoteCfg.buckets) && remoteCfg.buckets.length ? remoteCfg.buckets : ['Camera']);
            var targetBuckets = (opts.buckets && opts.buckets.length) ? opts.buckets.slice() : (
                (remoteCfg.thumbScope === 'all' && Object.keys(countsMap).length)
                    ? Object.keys(countsMap)
                    : selectedThumbBuckets.slice()
            );
            var targetSet = new Set(targetBuckets);
            var thumbIncVid = remoteCfg.thumbIncludeVideos !== false;

            var curScopeSig = String(remoteCfg.thumbScope || 'selected') + '|' + (thumbIncVid ? '1' : '0') + '|' + targetBuckets.slice().sort().join(',');
            var prevScopeSig = localStorage.getItem(KEYS.immichScopeSig) || '';
            var scopeChanged = (curScopeSig !== prevScopeSig);
            var checkpointMs = Number(localStorage.getItem(KEYS.immichCheckpointMs) || '0') || 0;
            var sinceSec = (fullReconcile || scopeChanged) ? 0 : Math.max(0, Math.floor(checkpointMs / 1000) - 86400);
            var effectiveSinceMs = (fullReconcile || scopeChanged) ? 0 : Math.max(0, checkpointMs - 86400000);

            reportThumbProg('syncing', (fullReconcile || scopeChanged) ? '正在全量索引手机相册头部...' : '正在增量索引手机相册...', '', 0, 0);

            var allHeaders = [];
            var maxSeenDateMs = checkpointMs;

            if (typeof plugin.listAssetHeaders === 'function') {
                var hRes = await plugin.listAssetHeaders({ sinceSec: sinceSec });
                var hList = (hRes && Array.isArray(hRes.assets)) ? hRes.assets : [];
                hList.forEach(function (a) {
                    if (!a) return;
                    var bkt = String(a.bucket || 'Other');
                    if (remoteCfg.thumbScope !== 'all' && targetSet.size > 0 && !targetSet.has(bkt)) return;
                    if (!thumbIncVid && (a.mediaType === 'video' || String(a.mime || '').startsWith('video/'))) return;
                    if (Number(a.dateMs || 0) > maxSeenDateMs) maxSeenDateMs = Number(a.dateMs || 0);
                    allHeaders.push(a);
                });
            } else {
                // 兼容 v1.1.12 旧 APK：使用 listPhotos 分页读取轻量头部
                var scanBkts = targetBuckets.length ? targetBuckets : ['Camera'];
                for (var bi = 0; bi < scanBkts.length; bi++) {
                    var bName = scanBkts[bi];
                    var off = 0;
                    while (true) {
                        var page = await plugin.listPhotos({
                            bucket: bName,
                            limit: 200,
                            offset: off,
                            sinceMs: effectiveSinceMs,
                            includeVideos: thumbIncVid
                        });
                        var pList = (page && Array.isArray(page.photos)) ? page.photos : [];
                        if (!pList.length) break;
                        pList.forEach(function (a) {
                            if (Number(a.dateMs || 0) > maxSeenDateMs) maxSeenDateMs = Number(a.dateMs || 0);
                            allHeaders.push(a);
                        });
                        if (pList.length < 200) break;
                        off += pList.length;
                    }
                }
            }

            if (!allHeaders.length) {
                if (mode !== 'auto') reportThumbProg('done', '相册索引已是最新（0 条待同步）', '', 0, 0);
                return { ok: true, mode: mode, updated: false, totalHeaders: 0 };
            }

            var headerById = {};
            allHeaders.forEach(function (a) {
                var aid = String(a.id || a.assetId || '');
                if (aid) headerById[aid] = a;
            });

            var needThumbsIds = [];
            var needOrigIds = [];
            var allBatchesOk = true;
            for (var di = 0; di < allHeaders.length; di += 500) {
                var diffBatch = allHeaders.slice(di, di + 500);
                var diffRaw = await sendXhr('POST', cleanBase + '/album/assets/diff', {
                    'Content-Type': 'application/json',
                    'X-Backup-Token': cfg.token
                }, JSON.stringify({ assets: diffBatch }), 20000);
                var diffRes = JSON.parse(diffRaw || '{}');
                if (diffRes && diffRes.ok) {
                    (diffRes.needThumbs || []).forEach(function (id) { needThumbsIds.push(String(id)); });
                    (diffRes.needOriginals || []).forEach(function (id) { needOrigIds.push(String(id)); });
                } else {
                    allBatchesOk = false;
                }
            }

            // 最高优先级：先上传后台点选/标记的 want_orig=1 原文件
            if (needOrigIds.length > 0 && !opts.thumbOnly) {
                var missingOrigIds = [];
                vipSelectedActive++;
                try {
                    for (var oi = 0; oi < needOrigIds.length; oi++) {
                        var origAsset = headerById[needOrigIds[oi]];
                        if (!origAsset) continue;
                        try {
                            var hInfo = await plugin.getPhotoSha256({ id: origAsset.id, path: origAsset.path || '', mediaType: origAsset.mediaType || 'image' });
                            if (!hInfo || !hInfo.hash) continue;
                            var chkRaw = await sendXhr('POST', cleanBase + '/album/check', {
                                'Content-Type': 'application/json',
                                'X-Backup-Token': cfg.token
                            }, JSON.stringify({ hashes: [hInfo.hash], assetHashes: { [String(origAsset.id)]: hInfo.hash } }), 15000);
                            var chkRes = JSON.parse(chkRaw || '{}');
                            if (chkRes && Array.isArray(chkRes.missing) && chkRes.missing.indexOf(hInfo.hash) !== -1) {
                                await uploadSinglePhotoResumable(plugin, cleanBase, cfg.token, origAsset, hInfo.hash, oi, needOrigIds.length, {
                                    syncedCount: oi,
                                    totalTargetCount: needOrigIds.length,
                                    dailyLimitMB: 0,
                                    syncMode: 'selected',
                                    isVip: true
                                });
                            }
                        } catch (origErr) {
                            var oMsg = (origErr && origErr.message) ? String(origErr.message) : String(origErr || '');
                            if (oMsg.indexOf('MISSING_ON_DEVICE') !== -1) {
                                missingOrigIds.push(String(origAsset.id));
                            } else {
                                reportAlbumLog('warn', 'immich_orig_skip', '原图按需上传跳过: ' + origAsset.name, {
                                    error: oMsg
                                });
                            }
                        }
                    }
                    if (missingOrigIds.length > 0) {
                        sendXhr('POST', cleanBase + '/album/assets/missing', {
                            'Content-Type': 'application/json',
                            'X-Backup-Token': cfg.token
                        }, JSON.stringify({ assetIds: missingOrigIds }), 12000).catch(function () {});
                    }
                } finally {
                    vipSelectedActive = Math.max(0, vipSelectedActive - 1);
                }
            }

            var uploadedThumbs = 0;
            if (needThumbsIds.length > 0) {
                for (var ti = 0; ti < needThumbsIds.length; ti += 20) {
                    await waitWhileVipActive(false);
                    if (!opts.manual && !(await checkWifi())) {
                        allBatchesOk = false;
                        reportThumbProg('paused', 'Wi-Fi 已断开，缩略图同步暂停', '', uploadedThumbs, needThumbsIds.length);
                        return { ok: false, reason: 'not_wifi' };
                    }
                    var idBatch = needThumbsIds.slice(ti, ti + 20);
                    var batchItems = [];
                    if (typeof plugin.getAssetThumbnails === 'function') {
                        var reqItems = idBatch.map(function (id) {
                            var h = headerById[id] || {};
                            return { id: id, mediaType: h.mediaType || 'image', name: h.name || '', bucket: h.bucket || '' };
                        });
                        var thRes = await plugin.getAssetThumbnails({ items: reqItems, thumbSize: 320 });
                        var tMap = {};
                        ((thRes && thRes.items) || []).forEach(function (x) {
                            if (x && x.id && x.thumb) tMap[String(x.id)] = x.thumb;
                        });
                        idBatch.forEach(function (id) {
                            var h = headerById[id];
                            if (h && tMap[id]) {
                                batchItems.push(Object.assign({}, h, { thumb: tMap[id] }));
                            }
                        });
                    } else if (typeof plugin.listPhotosWithThumbs === 'function') {
                        // 兼容 v1.1.12 旧 APK：按 bucket + offset 回查单页缩略图，仅抽取命中的 id
                        var idSet = new Set(idBatch);
                        var bktGroups = {};
                        idBatch.forEach(function (id) {
                            var h = headerById[id];
                            if (h && h.bucket) bktGroups[h.bucket] = true;
                        });
                        var bNames = Object.keys(bktGroups);
                        for (var gi = 0; gi < bNames.length; gi++) {
                            var gb = bNames[gi];
                            var goff = 0;
                            while (idSet.size > 0 && goff < 2000) {
                                var gRes = await plugin.listPhotosWithThumbs({ bucket: gb, limit: 40, offset: goff, thumbSize: 320, includeVideos: thumbIncVid });
                                var gItems = (gRes && Array.isArray(gRes.photos)) ? gRes.photos : [];
                                if (!gItems.length) break;
                                gItems.forEach(function (git) {
                                    var gid = String(git.id || '');
                                    if (idSet.has(gid) && git.thumb) {
                                        batchItems.push(git);
                                        idSet.delete(gid);
                                    }
                                });
                                if (gItems.length < 40) break;
                                goff += 40;
                            }
                        }
                    }

                    if (batchItems.length > 0) {
                        await sendXhr('POST', cleanBase + '/album/thumbs/batch', {
                            'Content-Type': 'application/json',
                            'X-Backup-Token': cfg.token
                        }, JSON.stringify({ items: batchItems }), 30000);
                        uploadedThumbs += batchItems.length;
                    }
                    reportThumbProg('syncing', '正在同步缩略图 ' + Math.min(ti + idBatch.length, needThumbsIds.length) + '/' + needThumbsIds.length, '', uploadedThumbs, needThumbsIds.length);
                }
            }

            if (allBatchesOk) {
                if (maxSeenDateMs > checkpointMs) {
                    localStorage.setItem(KEYS.immichCheckpointMs, String(maxSeenDateMs));
                }
                localStorage.setItem(KEYS.immichScopeSig, curScopeSig);
            }
            if (uploadedThumbs > 0 || mode !== 'auto') {
                reportThumbProg('done', uploadedThumbs > 0 ? ('增量同步完成，新增 ' + uploadedThumbs + ' 张缩略图') : '全部缩略图已是对齐状态', '', uploadedThumbs, needThumbsIds.length);
            }
            return { ok: true, mode: mode, updated: uploadedThumbs > 0, uploadedThumbs: uploadedThumbs, needOriginals: needOrigIds.length };
        } catch (e) {
            return { ok: false, error: (e && e.message) || String(e) };
        } finally {
            thumbSyncing = false;
        }
    }

    // 常态层：Wi-Fi 自动同步缩略图（已升级为 Immich 增量比对引擎）
    async function runThumbSync(opts) {
        return runImmichSync(opts);
    }

    window.AlbumSyncManager = {
        isNativeApp: isNativeApp,
        runSync: runSync,
        runImmichSync: runImmichSync,
        runThumbSync: runThumbSync,
        browseAndReportThumbs: browseAndReportThumbs,
        uploadSelectedPhotos: uploadSelectedPhotos,
        uploadBucketPhotos: uploadBucketPhotos,
        getStatusText: function () { return statusText; },
        resetCursor: function () {
            localStorage.removeItem(KEYS.sinceMs);
            localStorage.removeItem(KEYS.beforeMs);
            localStorage.removeItem(KEYS.scanOffset);
            localStorage.removeItem(KEYS.scanSig);
            localStorage.removeItem(KEYS.fullDoneSig);
            localStorage.removeItem(KEYS.lastMaxDateMs);
            localStorage.removeItem(KEYS.wrapPending);
            localStorage.removeItem(KEYS.syncedHashes);
        }
    };
})();
