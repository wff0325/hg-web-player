/* 短剧放映厅 · 播放器模块（按需加载）
 *
 * 为什么单独拆出来：播放器相关代码（无缝换集、清晰度、工具面板、弹幕、全屏、
 * 播放器交互）占了原 app.js 一半的体积（gzip 后约 42KB / 84KB）。首页首屏完全
 * 用不到它，所以拆到本文件，第一次打开详情页或进入 #/w/ 播放路由时由 app.js
 * 动态插入 <script> 加载。
 *
 * 约定：
 *  - 不直接访问 app.js 闭包里的变量，所有共享状态/工具函数都从 ctx 传入；
 *  - 对象型共享状态（play / detail / records / home）传引用，两边看到同一份；
 *  - 少数可变的 let（KEY / SHARE / quotaWarned / storeQuotaHit）在 ctx 上用
 *    getter/setter 暴露，这里用 ctx.XXX 读写；
 *  - 返回 { playEpisode, closePlayer, saveProgress } 给 app.js 调用。
 */
window.MR_PLAYER_FACTORY = function (ctx) {
  'use strict';
  const {
    $, el, esc, api, store, records, home, detail, detailPage, grid, card, normalize,
    fmtTime, openDetail, renderEpisodes, renderMine, rememberVid, rememberVidList,
    syncPlayBtn, syncReserveBtn, syncPushOne, syncPushKind, syncPushDelete,
    streamUrl, lowerQuality, QUALITIES, Q_LABEL, CFG, API, EP_PAGE_SIZE,
    toast, prewarm, play, hideNextSeason, lookupNextSeason, prefetchNextSeason,
    showNextSeasonPrompt, nextEpisode, isReserved, cancelReservation, reserveSeason,
    consumeReservation, maybeCheckReservations
  } = ctx;

  /* ---------------- 播放器 ---------------- */
  const player = $('player');
  // video 永远指向「当前正在播」的那个 <video>，videoBack 指向备用/预载的那个。
  // 换集时交换这两个引用和 is-back 标记，下面 60 多处 video.* 与所有常驻事件
  // 都不用改；预载好的下一集切回可见就能直接出画面，省掉 src/load() 的首帧等待。
  let video = $('video'), videoBack = $('videoBack');

  // 每个 <video> 各自维护一份「本集专用」监听（loadedmetadata/playing/error）。
  // 元素被回收成备用前必须清干净，否则旧集残留监听会在下一集误触发降档/续播。
  const dynListeners = new WeakMap();
  function dynOn(el, type, fn, opts) {
    el.addEventListener(type, fn, opts);
    let arr = dynListeners.get(el);
    if (!arr) dynListeners.set(el, arr = []);
    arr.push([type, fn]);
  }
  function dynClear(el) {
    const arr = dynListeners.get(el);
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) el.removeEventListener(arr[i][0], arr[i][1]);
    dynListeners.set(el, []);
  }

  /** 用户是否主动进了 iOS 原生全屏（而不是系统自己退出）。
   *  声明放在这里而不是 nativeFsResume 旁边：closePlayer 比它更早执行，
   *  放后面虽然靠函数调用时机侥幸不炸，但会形成 TDZ 引用隐患（同 notifyBannerShown）。 */
  let nativeFsWant = false;

  /** 换集/换源期间主动退出全屏的窗口期。此刻的 webkitendfullscreen
   *  不是用户操作，不该清掉 nativeFsWant（我们要在换源后重进）。
   *  同样提前声明：bindNativeFsEvents 在模块顶层就会读到它。 */
  let nativeFsSwitching = false;

  function currentEp() { return detail.episodes[play.index - 1]; }

  /* 首帧等待提示：解密代理首次要下载+解密整集，慢时给用户明确反馈 */
  const hint = { timer: 0, t0: 0 };
  function showHint(text) {
    const box = $('playerHint');
    box.hidden = false;
    hint.t0 = Date.now();
    hint.text = text;
    const paint = () => {
      const sec = Math.floor((Date.now() - hint.t0) / 1000);
      $('playerHintText').textContent = text + (sec >= 2 ? `（已等 ${sec}s）` : '');
    };
    paint();
    clearInterval(hint.timer);
    hint.timer = setInterval(paint, 1000);
  }
  function hideHint() {
    clearInterval(hint.timer);
    $('playerHint').hidden = true;
  }

  /**
   * 看一集就往后预下载 2 集（不含当前集，当前集由正常播放流程下载）。
   * 窗口 = 本集 + 后两集 = 3 个 vid；其中 slice(1) 的 2 集是预热目标。
   * 缓存淘汰改由后端 LRU（上限 20 个、按观看时间）负责，多设备各看各的不会互相删。
   */
  const PREWARM_AHEAD = 2;
  function cacheWindow(fromIndex) {
    const out = [];
    for (let i = fromIndex; i < fromIndex + PREWARM_AHEAD + 1 && i <= detail.episodes.length; i++) {
      const ep = detail.episodes[i - 1];
      if (ep && ep.vid) out.push(String(ep.vid));
    }
    return out;
  }

  /** 通知后端「这几集是最近在看的」：只刷新 mtime 供 LRU 排序，不删任何缓存。 */
  function keepCacheWindow(vids) {
    if (!vids || vids.length === 0) return;
    const qs = new URLSearchParams({ vids: vids.join(','), api_key: ctx.KEY });
    if (ctx.SHARE) qs.set('sharecode', ctx.SHARE);
    fetch(`${API}/cache/keep?${qs.toString()}`).catch(() => {});
  }

  /* ---------------- 无缝换集：后台预载下一集 ----------------
     当前集真正开始播放后才启动，避免抢当前集的取址/解密队列。
     只预载紧邻的下一集；预载失败不打扰用户，换集时照旧走 loadSource 兜底。
     /stream 命中缓存只要 5~15ms，剩下那些「卡一下」全是 video.load() 解析
     元数据 + 解码首帧的开销，所以要把解码提前到播放过程中做完。 */
  let nextPreloadToken = 0;
  let nextPreloaded = null;   // { vid, quality, el }

  function resetNextPreload() {
    nextPreloadToken += 1;
    nextPreloaded = null;
  }

  function preloadNextEpisode() {
    if (player.hidden || !detail.episodes.length || play.index >= detail.episodes.length) return;
    const ep = detail.episodes[play.index];   // 0-based：当前 index+1 就是下一集
    if (!ep || !ep.vid) return;
    const vid = String(ep.vid);
    if (nextPreloaded && nextPreloaded.vid === vid && nextPreloaded.quality === play.quality) return;

    const token = ++nextPreloadToken;
    nextPreloaded = null;
    const el = videoBack;
    dynClear(el);                 // 清掉它当「当前集」时残留的监听
    el.pause();
    el.playbackRate = play.speed;
    el.volume = video.volume;
    // 备用元素一律保持静音：它只在后台解码，绝不允许出声。
    // 以前这里跟当前集同步 muted，预载踢帧后再「恢复静音状态」，iOS 上
    // pause() 有时要等一帧才真正生效，这段空档里下一集的声音就跟着漏出来，
    // 和当前集混在一起 = 用户听到的「两个声音」。换集时 trySeamless 会把
    // 声音状态重新写回去，所以这里不需要提前同步。
    el.muted = true;
    let kicked = false;           // 每次换源只踢一次解码，避免反复 play 把声音反复带出来
    const markReady = () => {
      if (token !== nextPreloadToken || el !== videoBack || el.readyState < 2) return;
      nextPreloaded = { vid, quality: play.quality, el };
    };
    dynOn(el, 'loadeddata', markReady);
    dynOn(el, 'canplay', markReady);
    // 移动浏览器（iOS WebKit / 安卓 WebView / 微信内置）对「只 load 不播」的 video
    // 常只加载元数据、不解码首帧：readyState 停在 1，loadeddata/canplay 不来，
    // markReady 永不触发 → 下一集没有预载 → 换集只能现拉解码，表现就是「卡一下」。
    // 静音 play() 一下强制它解码首帧（静音可绕过自动播放限制），解码后立刻暂停归零。
    // play 被拒也不影响：load() 本身仍可能触发 loadeddata，走原来的路径。
    const kickDecode = () => {
      if (kicked) return;
      if (token !== nextPreloadToken || el !== videoBack) return;
      kicked = true;
      el.muted = true;
      const p = el.play();
      if (p && p.then) {
        p.then(() => {
          if (token !== nextPreloadToken || el !== videoBack) return;
          el.pause();
          // iOS 上 play() 的 promise resolve 时视频往往已经推进了几百毫秒，
          // 这里必须归零，否则备用元素会带着残值被 trySeamless 换上去，
          // 新集一开播进度条就在中间甚至直接跳完（2026-12-15 修的 iOS bug）。
          // seekable 为空时赋值会被浏览器忽略，所以放在 try 里且随后校验。
          try { el.currentTime = 0; } catch (e) { /* 元数据未就绪时忽略 */ }
          // pause() 在 iOS / 微信内置上偶尔要等一帧才真正停下；这期间元素
          // 仍是「在播」状态。下一帧再确认一次，还在播就强制静音并补一次
          // pause，保证它不会带着声音继续往下播。
          setTimeout(() => {
            if (el !== videoBack) return;      // 已经换上去当当前集了，别动它
            if (el.paused) return;
            el.muted = true;
            el.pause();
          }, 80);
        }).catch(() => {
          /* 自动播放被拒：保持静音，继续等 loadeddata / canplay。
             这里绝不能解除静音——被拒的 play() 在部分机型上会延后生效，
             一旦延后成功就是「静音开播 → 立刻恢复有声」，正好是两个声音的来源。 */
        });
      }
    };
    dynOn(el, 'loadedmetadata', kickDecode);
    el.src = streamUrl(vid, play.quality, detail.seriesId);
    el.load();
  }

  /** 目标集已经在备用播放器里解码好就直接互换，返回 true 表示完全跳过 loadSource。 */
  function trySeamless(index) {
    const ep = detail.episodes[index - 1];
    if (!ep || !ep.vid) return false;
    // iOS 原生全屏时绝不能做元素身份互换。
    //
    // 原生全屏（webkitEnterFullscreen）是绑在**具体那个 <video> 元素**上的，
    // 不是绑在页面上。下面的无缝换集要把 video / videoBack 两个元素互换身份，
    // 而全屏状态留在旧元素上——旧元素随即被设成 videoBack、src 被移除，
    // 于是 iOS 的全屏层里只剩一张卡在最后一帧的死图，盖在页面最顶层不退出，
    // 真正在播的新集反而在它下面、不在全屏里。
    // 用户看到的就是「看完的视频盖在上面不退出，自动连播不是全屏」。
    // 所以全屏中直接走普通换源路径，由 nativeFsResume 在换源后重进全屏。
    if (video && video.webkitDisplayingFullscreen) return false;
    const hit = nextPreloaded;
    if (!hit || hit.vid !== String(ep.vid) || hit.quality !== play.quality
        || hit.el !== videoBack || videoBack.readyState < 2 || videoBack.error) return false;

    // 进度必须在 play.index 改写之前存；force 绕过 ended 的早退
    saveProgress(true);
    loadToken += 1;             // 让旧集还在飞的 probe / 解码兜底全部失效
    netRetry = 0;
    nextPreloadToken += 1;      // 防止刚换上来的元素再被 markReady 写回旧状态
    const old = video, incoming = videoBack;
    const keepVol = old.volume, keepMuted = old.muted;

    // 交换身份：之后 video.* 与常驻监听都指向新元素，旧元素 pause 时
    // `e.target !== video` 守卫会丢弃它的事件，不会闪大播放键/错存进度。
    // 注意：这里先灭旧、再亮新，但两者在同一帧完成——CSS 给 .is-back 加了
    // will-change:opacity + translateZ(0)，移动端提前为备用视频建好独立合成层，
    // opacity 0↔1 同帧生效，不会出现「新视频还没上屏、旧视频已透明」的闪黑帧。
    old.id = 'videoBack';
    incoming.id = 'video';
    old.classList.add('is-back');
    incoming.classList.remove('is-back');
    video = incoming;
    videoBack = old;
    nextPreloaded = null;
    // 元素身份换了，新元素上还没有 iOS 全屏进出监听（见 bindNativeFsEvents）
    bindNativeFsEvents(video);
    bindNativeFsEvents(videoBack);

    // 先静音再暂停：iOS / 微信内置上 pause() 偶有一帧延迟，先掐掉声音
    // 才能保证「旧集不会和新集同时出声」。旧元素随后整段释放，不需要恢复声音。
    old.muted = true;
    old.pause();
    dynClear(old);
    // 换下的旧视频立刻释放 src 并 load() 清空：移动端（尤其微信 WebView）同时
    // 能持有的解码器很少，旧视频若继续占着 src/解码资源，新集和下一集预载会抢不到
    // 解码器，反而卡顿。它此刻已加 is-back 变透明，清画面看不见。
    old.removeAttribute('src');
    old.load();
    old.style.cssText = '';

    video.volume = keepVol;
    video.muted = keepMuted;
    video.playbackRate = play.speed;
    // 新集必须从 0 开始。
    //
    // 为什么需要显式归零：备用元素为了踢解码在后台静音 play() 过一段
    // （见 kickDecode），它的 currentTime 是那次播放留下的残值。iOS WebKit
    // 上「pause() 之后设 currentTime=0」是异步的，如果 trySeamless 恰好在这
    // 之前换上来，新集就带着残值开播——用户看到的正是「换下一集进度条直接
    // 跳到中间甚至结尾」。
    //
    // 旧实现用「currentTime > 0.5 就不归零」来保护续播，但那个判据是错的：
    // iOS 上 play() 的 promise resolve 时元素常已推进几百毫秒，残值本身就
    // 会 > 0.5，守卫直接把「该清的残值」当成「续播已设好」放过了。残值大小
    // 取决于 iOS 那一帧推进了多少，所以表现为偶发——残值接近结尾时就是
    // 「下一集进度直接到底」。
    // 而且续播（playEpisode 里的 video.currentTime = resume）在 trySeamless
    // 返回之后才执行，这个时刻根本不可能已经设过续播。
    // 改用显式标记：这里一律归零，并把元素标记成「续播尚未落定」，
    // 等 playEpisode 设完续播再清掉标记，避免 loadedmetadata 迟到时覆盖续播。
    incoming.__pendingSeek = null;   // 还没人设过续播位置
    const seekToZero = () => {
      if (video !== incoming) return;          // 期间又换集了，别动别人的进度
      if (incoming.__pendingSeek !== null) return;  // 续播已接管，别覆盖
      try { incoming.currentTime = 0; } catch (e) { /* 元数据未就绪，下面再补 */ }
    };
    seekToZero();
    dynOn(video, 'loadedmetadata', seekToZero, { once: true });
    // 兜底：pause() 万一没在当帧生效，下一帧再确认旧元素确实停了。
    // 它此刻已经是 videoBack，仍在播就等于「旧集声音」跟着新集一起响。
    setTimeout(() => {
      if (old !== videoBack || old.paused) return;
      old.muted = true;
      old.pause();
    }, 80);
    hideHint();

    // 无缝换集绕过了 loadSource 的解码兜底：如果这一集是 HEVC(hvc1)，
    // 浏览器解不了会黑屏有声音（videoWidth 恒为 0）。这里补同样的检测：
    // 换上来后 4 秒还没有画面就自动降一档重新加载。
    //
    // 失效判断不能用 nextPreloadToken（它会被下一次预载改写，导致兜底被
    // 无辜取消）；这里捕获 loadToken 快照 + 元素身份双重确认。
    if (play.quality !== '360p') {
      const tokenAt = loadToken;
      const elAt = video;
      setTimeout(() => {
        if (tokenAt !== loadToken || elAt !== video) return;  // 已换集/换源
        if (elAt.videoWidth !== 0) return;                    // 有画面，正常
        if (elAt.readyState < 2) return;                      // 还没解析完，交给 error 分支
        const lower = lowerQuality(play.quality);
        toast('这台设备解不了 ' + play.quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
        play.quality = lower;
        store.set('mr.quality', lower);
        $('qualityBtn').textContent = lower.replace('p', 'P');
        loadSource(detail.episodes[play.index - 1].vid, lower, elAt.currentTime || 0, true);
      }, 4000);
    }
    return true;
  }

  /**
   * 播放器标题：剧名跑马灯 + 集数徽章。
   * 短标题静止居中，长标题来回滚动；外层 #playerTitle 的 textContent 仍是完整
   * 「剧名 · 第 N 集」，与旧实现一致（测试/无障碍依赖这点）。
   */
  /** 播放并兜底「移动端自动播放被拒」。
   *  换集后新的 <video> 元素没有用户手势授权，iOS / 微信内置常拒绝 play()；
   *  被拒后原来只显示播放键，但锁定状态下播放键被 CSS 隐藏（.player.locked
   *  .player-center{opacity:0}）、点画面也只闪解锁条不播 → 停在黑场首帧 = 持续黑屏。
   *  这里先静音重试（静音自动播放各端都允许），成功再恢复声音；仍失败才显示播放键，
   *  且锁定状态自动解锁，保证用户能手动恢复。 */
  function playWithFallback(el, wantMuted) {
    const p = el.play();
    if (!p || typeof p.then !== 'function') return;
    p.catch(() => {
      el.muted = true;
      const p2 = el.play();
      if (!p2 || typeof p2.then !== 'function') return;
      p2.then(() => {
        // 用户在这次异步等待期间可能已经暂停：不该再自动改状态，
        // 否则会绕开用户的暂停意图。
        if (el.paused) return;
        el.muted = !!wantMuted;
      }).catch(() => {
          $('bigPlay').classList.remove('hide');
          if (play.locked) setLocked(false);
        });
    });
  }

  async function playEpisode(index) {
    if (!detail.episodes.length) return;
    // 备用播放器里已经解码好的集直接切过去；必须在 play.index 改写前判断
    const seamless = trySeamless(index);
    play.index = Math.min(Math.max(1, index), detail.episodes.length);
    const ep = currentEp();
    if (!ep) return;
    // 播放了预约等来的新季 → 预约自动销账（用户要求「播放后自动消失」）
    consumeReservation(detail.seriesId);
    hideNextSeason();
    closePanels();            // 换集时把上一集留着的面板收掉
    rememberVid(detail.seriesId, ep.vid);   // 兜底名单：后端取不到剧集列表时仍能删当前集
    // 同时把整部剧的 vid 名单记全，保证预热落盘的分集在删缓存时不会漏
    rememberVidList(detail.seriesId, detail.episodes);
    player.hidden = false;
    document.body.style.overflow = 'hidden';
    history.replaceState(null, '', '#/w/' + detail.seriesId + '/' + play.index);
    $('playerTitle').textContent = `${detail.meta ? detail.meta.title : ''} · 第 ${ep.index} 集`;
    $('qualityBtn').textContent = (play.quality || 'auto').replace('p', 'P');
    $('bigPlay').classList.add('hide');
    $('seekPlayed').style.width = '0%';
    $('seekBuffer').style.width = '0%';
    applyView();             // 旋转/画面模式跨集保持，但要按当前容器重算尺寸

    const hist = records.history()[detail.seriesId];
    const resume = hist && hist.index === ep.index ? hist.t : 0;

    if (seamless) {
      // 画面已经在备用元素里解码好了：不碰 src、不 load()，也不弹「正在准备」。
      // 只需把弹幕时间轴接到新集，然后立刻起播。
      loadDanmaku(ep.vid);
      dmAlign();
      if (resume > 3 && resume < (video.duration || 0) - 5) {
        // 标记续播已接管，否则 trySeamless 里那个 once 的 seekToZero
        // 如果晚于此处触发（元数据迟到），会把续播位置打回 0。
        video.__pendingSeek = resume;
        video.currentTime = resume;
        toast(`已续播 ${fmtTime(resume)}`);
        dmAlign();
      }
      playWithFallback(video, video.muted);
    } else {
      showHint(`正在准备 ${(play.quality || '').toUpperCase()} 片源，首次播放需服务端解密`);
      loadSource(ep.vid, play.quality, resume, true);
      loadDanmaku(ep.vid);    // 弹幕与片源并行拉，互不阻塞
    }
    // iOS 原生全屏下换集：改 src + load() 会把 <video> 踢出系统全屏，
    // 这里尝试重进（成功则全屏连播不断，失败则正常退出，见 nativeFsResume）。
    // seamless 分支不用调：trySeamless 里已经挡掉了「正在原生全屏」的情况
    // （那种情况强制走普通换源），而且 seamless 会交换 video / videoBack 的
    // 元素身份，nativeFsResume 捕获的旧元素此时已被 removeAttribute('src')，
    // 重试阶梯只会打在死元素上，白等几轮。
    if (!seamless) nativeFsResume();

    // 看一集就往后预热 5 集 + 弹幕预取 + 标记活跃：当前集一开始加载就排队，
    // 不再依赖 playing 事件（禁自动播放 / 用户暂停时 playing 不来，预热就永远不发）。
    // 后端取址队列区分优先级：预热是 low，排在用户点播（high）后面，
    // 提前排队不会抢当前集的取址位，用户连点下一集时缓存多半已就绪。
    // 缓存不再按窗口删文件——后端统一 LRU（上限 20 个、按观看时间淘汰），
    // 多设备共用一个后端时各看各的，谁也不会把对方正在看的缓存删掉。
    // 注意：这里绝不能用 loadToken 做竞态守卫——loadSource 里的重试/降清晰度
    // 都会 ++loadToken（见 loadSource 首行），首播慢时 3 秒内几乎必然重试，
    // 结果整个「预热 + 活跃标记」被跳过，表现就是「后面几集没缓存」。
    // 改用只在换集时才递增的 windowSeq：同一集内的源重试不影响窗口任务。
    const myWindow = ++windowSeq;
    const windowIds = cacheWindow(play.index);
    if (windowIds.length > 1) {
      // 立即把窗口标记成活跃（刷新 mtime），不依赖 3 秒定时器能否跑起来。
      keepCacheWindow(windowIds);
      setTimeout(() => {
        if (myWindow !== windowSeq || player.hidden) return;
        for (const vid of windowIds.slice(1)) prewarm(vid, play.quality);  // 后两集
        prefetchDanmaku(windowIds.slice(1));   // 后两集弹幕先拉到内存，换集零等待
        keepCacheWindow(windowIds);            // 预热排队后再标记一次活跃
      }, 3000);
    }

    // 无缝切过来的这一集已经能播，立刻排上下一集的预载；
    // 常规路径则等 playing 事件再预载，避免和当前集抢取址队列。
    if (seamless) preloadNextEpisode();

    renderEpisodes();
    updateQualityMenu();
    if (!$('epSheet').hidden) renderEpSheet();
    prefetchNextSeason();   // 最后两集时提前查下一季（命中缓存后季末提示不再等搜索）
  }

  /* 播放源加载：区分「解码不支持」与「网络/解密慢」，后者绝不降档 */
  let loadToken = 0;
  let netRetry = 0;
  // 缓存窗口/预热的竞态守卫：只在「换集」时递增，不受同集内 loadSource 重试影响。
  let windowSeq = 0;

  /* 探测这个 URL 给的是视频还是错误 JSON。
     注意：360P 是后端 302 到 CDN，跨域重定向会让 fetch 抛错（CORS），
     这种情况返回 unknown，交给 <video> 自己判断，不能当成失败去重试。 */
  async function probeSource(url) {
    try {
      const r = await fetch(url, { headers: { Range: 'bytes=0-1' }, cache: 'no-store' });
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      return { video: ct.indexOf('video/') === 0, status: r.status, unknown: false };
    } catch (e) {
      return { video: false, status: 0, unknown: true };
    }
  }

  async function loadSource(vid, quality, resume, resetRetry) {
    const token = ++loadToken;
    if (resetRetry) netRetry = 0;
    const url = streamUrl(vid, quality, detail.seriesId);
    const qLabel = quality.toUpperCase();

    showHint(`正在准备 ${qLabel} 片源…`);
    const probe = await probeSource(url + '&_t=' + Date.now());
    if (token !== loadToken) return;

    if (!probe.video && !probe.unknown) {
      // 服务端还没解密好 / 上游被限流 / 502 —— 这是服务端问题，绝不降清晰度
      if (netRetry < 4) {
        netRetry += 1;
        showHint(`服务端还在准备 ${qLabel}（第 ${netRetry} 次重试）`);
        setTimeout(() => {
          if (token === loadToken) loadSource(vid, quality, resume, false);
        }, 1000 * netRetry + 500);
      } else {
        hideHint();
        toast('服务端解密失败，稍后点播放重试');
        $('bigPlay').classList.remove('hide');
      }
      return;
    }

    // iOS 原生全屏里换源：改 src + load() 会让 iOS 把 <video> 踢出系统全屏，
    // 而且踢得不干净时全屏层会留着上一集的最后一帧盖在顶层（用户看到「看完的
    // 视频盖在上面不退出」）。这里先主动退出，状态就干净了，换源完成后再由
    // nativeFsResume 重进全屏——主动退出 + 重进，比让 iOS 硬踢可靠。
    if (video.webkitDisplayingFullscreen) {
      withNativeFsSwitch(() => {
        try { video.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
      });
    }
    // 换了 src 就是全新加载，上一集留下的「续播已接管」标记必须清掉，
    // 否则本集该归零/该续播时会被旧标记错误跳过。
    video.__pendingSeek = null;
    // 正常加载不带 _t，浏览器可复用；只有重试时才加时间戳绕开失败响应
    video.src = netRetry > 0 ? url + '&_t=' + Date.now() : url;
    video.load();
    endHold();                         // 换源时清掉长按快进，避免残留 3×
    video.playbackRate = play.speed;   // 切集/切清晰度后保持倍速

    const onMeta = () => {
      if (video.playbackRate !== play.speed) video.playbackRate = play.speed;
      if (resume > 3 && resume < (video.duration || 0) - 5) {
        video.currentTime = resume;
        toast(`已续播 ${fmtTime(resume)}`);
      }
      dmAlign();                 // 弹幕时间轴对齐到本集（续播点），不清屏
      playWithFallback(video, video.muted);
    };
    dynOn(video, 'loadedmetadata', () => { hideHint(); }, { once: true });
    dynOn(video, 'loadedmetadata', onMeta, { once: true });
    dynOn(video, 'playing', () => {
      hideHint();
      // 兜底：设备没有 HEVC 解码器时，浏览器不会报错，只会「有声音没画面」
      // （videoWidth 恒为 0）。这种情况才提示换 360P，避免误伤能播的机器。
      if (quality === '360p') return;
      setTimeout(() => {
        if (token !== loadToken) return;
        if (video.videoWidth === 0 && !video.paused) {
          const lower = lowerQuality(quality);
          toast('这台设备解不了 ' + quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
          play.quality = lower;
          store.set('mr.quality', lower);
          $('qualityBtn').textContent = lower.replace('p', 'P');
          loadSource(vid, lower, video.currentTime || 0, true);
        }
      }, 4000);
    }, { once: true });

    dynOn(video, 'error', () => {
      if (token !== loadToken) return;
      hideHint();
      const code = video.error ? video.error.code : 0;
      // 走到这里说明服务端确实给了视频，但设备解不了（HEVC 常见）
      if (code === 3 || code === 4) {
        if (quality !== '360p') {
          const lower = lowerQuality(quality);
          toast('这台设备解不了 ' + quality.toUpperCase() + '，已降到 ' + lower.toUpperCase());
          play.quality = lower;
          store.set('mr.quality', lower);
          $('qualityBtn').textContent = lower.replace('p', 'P');
          loadSource(vid, lower, video.currentTime || 0, true);
        } else {
          toast('本集暂不可播，换一集试试');
        }
      } else {
        toast('播放中断，点播放键重试');
        $('bigPlay').classList.remove('hide');
      }
    }, { once: true });
  }

  function closePlayer() {
    // 全屏状态点左上角返回时，必须先退出系统全屏，否则播放器虽然 hidden，
    // 浏览器还停在全屏态 → 页面黑屏卡住、要再滑一下才恢复。
    if (document.fullscreenElement) {
      try {
        const p = document.exitFullscreen();
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* 忽略：下面仍继续关播放器 */ }
    }
    // iOS 原生全屏也要退：它绑在 <video> 元素上，不是 document.fullscreenElement，
    // 不显式退出的话关闭播放器后系统全屏层还挂着，回到详情页就是一屏黑。
    nativeFsWant = false;      // 关播放器后别再自动重进
    if (video && video.webkitDisplayingFullscreen) {
      try { video.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
    }
    if (videoBack && videoBack.webkitDisplayingFullscreen) {
      try { videoBack.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
    }
    // iOS 伪全屏：关播放器时一并摘掉，否则 body 的 overflow:fixed 会残留，
    // 回到详情页后整页滚不动。
    if (player.classList.contains('ios-fs')) {
      player.classList.remove('ios-fs');
      document.body.classList.remove('ios-fs-lock');
    }
    saveProgress();
    hideNextSeason();
    endHold();                 // 关播放器时清掉长按快进状态
    dmClear();                 // 弹幕一并清屏（下集进播放器会重新拉）
    dm.awaitMeta = false;      // 关播放器复位换集冻结点，避免下集弹幕卡住
    // 关播放器就结束定时与锁定：下次进来是干净状态
    if (play.sleepTimer) { clearInterval(play.sleepTimer); play.sleepTimer = 0; }
    play.sleepAt = 0;
    updateSleepBadge();
    setLocked(false);
    if (detail.seriesId) history.replaceState(null, '', '#/d/' + detail.seriesId);
    resetNextPreload();        // 关播放器时把后台预载一起撤掉，别留着占缓存/占解码器
    video.pause();
    // 清掉 applyView 写死的内联尺寸/旋转：旋转过的剧退出后如果残留，
    // 下次打开或返回上一页还会带着 rotate(90deg) 和固定宽高，画面卡住。
    video.style.width = '';
    video.style.height = '';
    video.style.transform = '';
    video.removeAttribute('src');
    video.load();
    dynClear(video);
    videoBack.muted = true;    // 先掐声音再停：iOS 上 pause() 可能晚一帧才生效
    videoBack.pause();
    videoBack.removeAttribute('src');
    videoBack.load();
    dynClear(videoBack);
    player.hidden = true;
    // 关播放器后若还停在详情页，body 要继续锁住（详情页自己滚）。
    // 注意：安卓/平板系统全屏退出时 fullscreenchange 晚于这里触发，
    // 那之后会再改一次 overflow/尺寸，所以延迟一帧再兜底复位一次，
    // 避免「返回后页面卡住、要再滑一下才恢复」。
    const syncOverflow = () => {
      document.body.style.overflow = detailPage.hidden ? '' : 'hidden';
    };
    syncOverflow();
    requestAnimationFrame(syncOverflow);
    setTimeout(syncOverflow, 300);
    // 进度已在开头 saveProgress 落盘，这里把依赖它的界面全部重刷一遍：
    // 选集列表（看过的集数标记）、详情页「继续观看第 N 集」按钮、
    // 以及「我的」页继续观看列表的集数/进度条。漏掉任何一个都会显示旧的集数。
    renderEpisodes();
    syncPlayBtn();
    if (home.view === 'mine') renderMine();
  }

  /** 观看历史上限：只保留最近 HIST_MAX 条。
   *
   *  localStorage 只有约 5MB，而每条记录都带剧名和封面 URL（封面链接常有
   * 上百字符）。历史以前是**无界增长**的——看得越多，写入越接近配额上限，
   * 一旦撑爆，store.set 里的 try/catch 会把 QuotaExceededError 静默吞掉，
   * 表现为「进度莫名丢失」「收藏没了」，而且不报错、无从排查。
   * 按 ts 保留最近的若干条，把占用压到可控范围。收藏（favs）不在此列，
   * 那是用户明确要留下的。 */
  const HIST_MAX = 200;
  function pruneHistory(hist) {
    const keys = Object.keys(hist);
    if (keys.length <= HIST_MAX) return;
    // 按时间戳升序，删掉最旧的，直到回到上限
    keys.sort((a, b) => (Number(hist[a] && hist[a].ts) || 0) - (Number(hist[b] && hist[b].ts) || 0));
    const drop = keys.length - HIST_MAX;
    for (let i = 0; i < drop; i++) delete hist[keys[i]];
  }

  function saveProgress(force) {
    const ep = currentEp();
    if (!ep || !detail.seriesId) return;
    const t = video.currentTime || 0;
    if (!t || (!force && video.ended)) return;
    const hist = records.history();
    hist[detail.seriesId] = {
      id: detail.seriesId,
      title: detail.meta ? detail.meta.title : '',
      cover: detail.meta ? detail.meta.cover : '',
      eps: detail.episodes.length,
      index: ep.index,
      vid: ep.vid,
      t,
      ts: Date.now()
    };
    pruneHistory(hist);
    records.setHistory(hist);
    // 写不进去说明本地空间满了：这一次进度已经丢了，明确告知，
    // 否则用户只会觉得「进度怎么又没了」。每会话只提示一次，别每集都弹。
    if (ctx.storeQuotaHit && !ctx.quotaWarned) {
      ctx.quotaWarned = true;
      toast('本地存储已满，观看进度可能无法保存。请到「我的」清空记录或清理缓存', 4200);
    }
    syncPushOne(hist[detail.seriesId], force);   // 同步到其它设备（节流，失败不影响播放）
  }


  /* ---------------- 清晰度 ---------------- */
  function updateQualityMenu() {
    const menu = $('qualityMenu');
    menu.innerHTML = '';
    QUALITIES.forEach((q) => {
      const needHevc = q !== '360p';
      const disabled = false;
      const b = el('button', q === play.quality ? 'on' : '');
      b.style.opacity = disabled ? '.42' : '1';
      const tag = disabled ? '不支持' : (q === '360p' ? 'H.264' : (q === '1080p' ? '最高' : 'HEVC'));
      b.innerHTML = `<span>${Q_LABEL[q]}</span><span class="tag">${tag}</span>`;
      b.addEventListener('click', () => {
        if (disabled) { toast('当前浏览器不支持 HEVC 解码，请用 360P'); return; }
        switchQuality(q);
      });
      menu.appendChild(b);
    });
    menu.hidden = true;
  }

  function switchQuality(q) {
    if (q === play.quality) { $('qualityMenu').hidden = true; return; }
    const t = video.currentTime;
    const paused = video.paused;
    play.quality = q;
    store.set('mr.quality', q);
    $('qualityBtn').textContent = q.replace('p', 'P');
    const ep = currentEp();
    if (ep) {
      showHint(`正在切换 ${q.toUpperCase()}，首次切换需服务端解密`);
      loadSource(ep.vid, q, t, true);
      if (!paused) dynOn(video, 'playing', () => video.play().catch(() => {}), { once: true });
    }
    $('qualityMenu').hidden = true;
    toast('已切换到 ' + Q_LABEL[q]);
  }

  /* ---------------- 工具面板：定时停止 / 画面模式 / 旋转 / 倍速 ---------------- */
  const RATES = [0.75, 1, 1.25, 1.5, 2, 3];
  const speedLabel = (n) => (n === 1 ? '1.0×' : String(n) + '×');

  function setSpeed(n) {
    const v = Number(n);
    if (RATES.indexOf(v) < 0) return;
    play.speed = v;
    // 长按三倍速期间不要覆盖当前播放速率，松手时 endHold 会回到新的 play.speed
    if (!play.holdActive) video.playbackRate = v;
    store.set('mr.speed', v);
    renderToolsMenu();
    toast('倍速 ' + speedLabel(v));
  }

  const ASPECTS = [
    { id: 'contain', label: '适应' },
    { id: 'cover', label: '填充' },
    { id: 'fill', label: '拉伸' },
    { id: 'none', label: '原始' }
  ];
  const ROTATES = [0, 90, 180, 270];
  const SLEEPS = [
    { min: 0, label: '关' }, { min: 15, label: '15分' }, { min: 30, label: '30分' },
    { min: 45, label: '45分' }, { min: 60, label: '60分' }, { min: 90, label: '90分' }
  ];

  /** 读回上次的画面设置。 */
  function loadView() {
    const v = store.get('mr.view', null);
    if (v && typeof v === 'object') {
      if (ASPECTS.some((a) => a.id === v.aspect)) play.view.aspect = v.aspect;
      const r = Number(v.rotate);
      if (ROTATES.indexOf(r) >= 0) play.view.rotate = r;
    }
  }

  /** 应用画面模式与旋转。旋转 90/270 时宽高互换，靠绝对定位 + margin:auto 保持居中。 */
  function applyView() {
    const rot = play.view.rotate || 0;
    video.style.objectFit = play.view.aspect || 'contain';
    if (!rot) {
      video.style.width = '';
      video.style.height = '';
      video.style.transform = '';
      return;
    }
    // 用 offsetWidth/offsetHeight（布局尺寸），不用 getBoundingClientRect：
    // 后者返回的是「变换后」的包围盒，一旦 .player 上有 transform（伪全屏、
    // 或将来再加的任何变换），宽高会被对调，拿它算 90/270 的 swap 就反了，
    // 画面被拉扁或裁掉。offsetWidth/offsetHeight 不受 transform 影响。
    const bw = player.offsetWidth;
    const bh = player.offsetHeight;
    // 播放器还没显示（尺寸为 0）时不量，等 playEpisode 里再算一次
    if (!bw || !bh) return;
    const swap = rot === 90 || rot === 270;
    video.style.width = swap ? bh + 'px' : '';
    video.style.height = swap ? bw + 'px' : '';
    video.style.transform = 'rotate(' + rot + 'deg)';
  }

  function setView(patch) {
    Object.assign(play.view, patch);
    store.set('mr.view', play.view);
    applyView();
    renderToolsMenu();
  }

  /* 定时停止：到点暂停并保存进度（不关播放器，方便回来接着看） */
  function sleepLeftMs() { return play.sleepAt ? Math.max(0, play.sleepAt - Date.now()) : 0; }

  function updateSleepBadge() {
    const badge = $('sleepBadge');
    const left = sleepLeftMs();
    if (!left) { badge.hidden = true; return; }
    const sec = Math.ceil(left / 1000);
    badge.hidden = false;
    badge.textContent = '定时 ' + String(Math.floor(sec / 60)).padStart(2, '0')
      + ':' + String(sec % 60).padStart(2, '0');
  }

  function setSleep(min) {
    if (play.sleepTimer) { clearInterval(play.sleepTimer); play.sleepTimer = 0; }
    play.sleepAt = min > 0 ? Date.now() + min * 60000 : 0;
    if (play.sleepAt) {
      play.sleepTimer = setInterval(() => {
        updateSleepBadge();
        if (sleepLeftMs() > 0) return;
        clearInterval(play.sleepTimer);
        play.sleepTimer = 0;
        play.sleepAt = 0;
        updateSleepBadge();
        video.pause();
        saveProgress();
        renderToolsMenu();
        toast('定时停止：已暂停播放');
      }, 1000);
    }
    updateSleepBadge();
    renderToolsMenu();
    if (min > 0) toast(min + ' 分钟后自动暂停');
  }

  /** 工具面板：定时 / 画面 / 旋转 三组分段按钮。 */
  function renderToolsMenu() {
    const menu = $('toolsMenu');
    menu.innerHTML = '';
    const group = (title, items, current, onPick) => {
      menu.appendChild(el('div', 'group-title', title));
      const row = el('div', 'row');
      items.forEach((it) => {
        const b = el('button', String(it.value) === String(current) ? 'on' : '', it.label);
        b.addEventListener('click', (ev) => { ev.stopPropagation(); onPick(it.value); });
        row.appendChild(b);
      });
      menu.appendChild(row);
    };
    // 计时中不精确等于某个选项，用剩余分钟数就近高亮
    const sleepCur = play.sleepAt ? Math.ceil(sleepLeftMs() / 60000) : 0;
    group('定时停止', SLEEPS.map((s) => ({ value: s.min, label: s.label })),
      sleepCur, (v) => setSleep(Number(v)));
    group('画面', ASPECTS.map((a) => ({ value: a.id, label: a.label })),
      play.view.aspect, (v) => setView({ aspect: v }));
    group('旋转', ROTATES.map((r) => ({ value: r, label: r + '°' })),
      play.view.rotate, (v) => setView({ rotate: Number(v) }));
    group('跨季连播', [{ value: 'off', label: '关' }, { value: 'on', label: '开' }],
      play.crossSeason ? 'on' : 'off', (v) => setCrossSeason(v === 'on'));
    group('倍速', RATES.map((r) => ({ value: r, label: speedLabel(r) })),
      play.speed, (v) => setSpeed(v));
    group('弹幕字号', [{ value: 's', label: '小' }, { value: 'm', label: '中' }, { value: 'l', label: '大' }],
      dm.size, (v) => setDmSize(v));
    group('弹幕行数', DM_ROWS_OPTIONS.map((n) => ({ value: n, label: n + ' 行' })),
      dm.rows, (v) => setDmRows(v));
    group('弹幕速度', [{ value: 'fast', label: '快' }, { value: 'medium', label: '中' }, { value: 'slow', label: '慢' }],
      dm.speed, (v) => setDmSpeed(v));
    // 透明度：滑轨（拖动实时生效，松手才 toast + 重建，避免打断拖动）
    menu.appendChild(el('div', 'group-title', '弹幕透明度'));
    const opRow = el('div', 'row tools-opacity');
    const opRng = el('input');
    opRng.type = 'range'; opRng.min = '10'; opRng.max = '100'; opRng.step = '5';
    opRng.value = String(Math.round(dm.opacity * 100));
    const opVal = el('span', 'val', Math.round(dm.opacity * 100) + '%');
    opRng.addEventListener('input', () => {
      opVal.textContent = opRng.value + '%';
      setDmOpacityLive(Number(opRng.value) / 100);
    });
    opRng.addEventListener('change', () => setDmOpacity(Number(opRng.value) / 100));
    opRow.appendChild(opRng); opRow.appendChild(opVal);
    menu.appendChild(opRow);
    // iOS 上两种全屏各有取舍，给用户自己选；非 iOS 设备不显示这一组。
    if (isIOSDevice()) {
      group('iOS 全屏方式', [
        { value: 'auto', label: '自动' },
        { value: 'web', label: '网页' },
        { value: 'native', label: '原生' },
      ], store.get('mr.fsMode', 'auto'), (v) => setFsMode(v));
      const tips = {
        auto: isStandalone()
          ? '当前在主屏幕模式：自动用网页全屏，是真全屏且弹幕正常。'
          : '当前在浏览器内：自动用原生全屏，真全屏但没有弹幕。'
            + '想要「真全屏 + 弹幕」，请 Safari 分享 → 添加到主屏幕后再打开。',
        web: '网页全屏：DOM 完整，弹幕和下一集提示都在。'
          + (isStandalone() ? '主屏幕模式下这就是真全屏。'
            : '浏览器内会留着地址栏和工具栏。'),
        native: '原生全屏：iOS 系统接管，真全屏、自动转横屏，但没有弹幕。',
      };
      menu.appendChild(el('div', 'hint', tips[store.get('mr.fsMode', 'auto')] || tips.auto));
    }
    menu.appendChild(el('div', 'hint', '底栏图标：弹幕 / 上一集 / 下一集 / 选集 / 全屏 / 工具。'
      + '锁定后控件隐藏、点画面不再暂停；右侧中部可解锁。'));
  }

  /** 切换 iOS 全屏方式。若当前正处在网页伪全屏里，先退出再让新设置生效，
   *  否则用户会以为「切了没反应」。 */
  function setFsMode(v) {
    store.set('mr.fsMode', v);
    if (player.classList.contains('ios-fs') && v !== 'web') exitIosFs();
    renderToolsMenu();
    toast(v === 'auto' ? '已交给系统自动选择' : (v === 'web' ? '网页全屏' : '原生全屏'), 1400);
  }

  /** 跨季连播：本季最后一集放完，自动接下一季第 1 集。 */
  function setCrossSeason(on) {
    play.crossSeason = !!on;
    store.set('mr.crossSeason', play.crossSeason);
    renderToolsMenu();
    toast(play.crossSeason ? '本季看完会自动接下一季' : '已关闭跨季连播');
  }

  /** 锁定状态下临时露出解锁条：平时不挡画面，点一下才出现，2.6s 后自动淡出。 */
  function flashUnlock() {
    if (!play.locked) return;
    player.classList.add('lock-hint');
    clearTimeout(play.hintTimer);
    play.hintTimer = setTimeout(() => {
      if (play.locked) player.classList.remove('lock-hint');
    }, 2600);
  }

  /** 锁定 / 解锁控件（防误触）。 */
  function setLocked(on) {
    play.locked = !!on;
    player.classList.toggle('locked', play.locked);
    $('lockBar').hidden = !play.locked;
    clearTimeout(play.hintTimer);
    if (play.locked) {
      player.classList.remove('idle');
      $('toolsMenu').hidden = true;
      $('qualityMenu').hidden = true;
      $('epSheet').hidden = true;
      flashUnlock();          // 刚锁上先提示一下「怎么解锁」，随后自动消失
    } else {
      player.classList.remove('lock-hint');
    }
  }

  /* ---------------- 长按三倍速 ---------------- */
  // 触屏（以及鼠标）按住画面 420ms 起 3× 快进，松手回到原倍速；
  // 锁定状态下同样可用——这是锁定后唯一的操作，不影响防误触。
  const HOLD_MS = 420;
  const HOLD_RATE = 3;

  /** 落在控件/菜单上的按压不算长按（否则拖进度条、点按钮会误触发）。 */
  function isControlTarget(t) {
    return !!(t && t.closest
      && t.closest('button, .seek, .quality-menu, .tools-menu, .ep-sheet, .lock-bar, .player-top, .player-bottom'));
  }

  function startHold(e) {
    if (e && e.button !== undefined && e.button > 0) return;   // 只认主键/单指
    if (isControlTarget(e && e.target)) return;
    if (video.paused) return;
    clearTimeout(play.holdTimer);
    play.holdTimer = setTimeout(() => {
      if (video.paused) return;
      play.holdActive = true;
      play.holdFired = true;
      video.playbackRate = HOLD_RATE;
      $('speedHoldBadge').hidden = false;
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (ignore) { /* 忽略 */ } }
    }, HOLD_MS);
  }

  function endHold() {
    clearTimeout(play.holdTimer);
    if (!play.holdActive) return;
    play.holdActive = false;
    video.playbackRate = play.speed;
    $('speedHoldBadge').hidden = true;
  }

  player.addEventListener('pointerdown', (e) => {
    play.holdFired = false;      // 新手势：重置长按标记
    if (play.locked) flashUnlock();
    startHold(e);
  });
  window.addEventListener('pointerup', endHold);
  window.addEventListener('pointercancel', endHold);
  player.addEventListener('pointerleave', endHold);
  window.addEventListener('blur', endHold);

  /* ---------------- 弹幕 ---------------- */
  // 官方时间轴弹幕：进入某集时向 /danmaku 拉一次（服务端做签名+分页+缓存），
  // 前端只按 currentTime 投放。拿不到时提示「接口不可用」，绝不说成「本集没弹幕」。
  const DM_SIZES = { s: 14, m: 17, l: 21 };
  const DM_TOP = 48;          // 第一条轨道下移，避开顶栏标题与清晰度

  // 官方弹幕把表情写成 [赞] [比心] 这类占位符，客户端自己换图。我们拿不到那套
  // 图片资源，改用 Twemoji 的扁平彩色表情（已下载到 assets/emoji/，本地加载、
  // 不依赖外网，各平台字形一致）。表里没有的 token 保持原样（显示成 [xxx]）。
  const DM_EMOJI = {
    // 点赞/应援
    赞: '👍', 点赞: '👍', 强: '👍', 棒: '👍', 牛: '👍', 给力: '👍',
    鼓掌: '👏', 撒花: '👏', 送花: '💐', 花: '💐', 玫瑰: '🌹',
    比心: '❤️', 爱心: '❤️', 心: '❤️', 送心: '❤️', 两颗心: '💕',
    // 笑/开心
    爽: '😆', 大笑: '😄', 笑: '😄', 笑哭: '😂', 呲牙: '😁', 偷笑: '🤭',
    奸笑: '😏', 调皮: '😜', 坏笑: '😏', 开心: '😄', 兴奋: '🤩',
    // 爱慕/害羞
    爱慕: '😍', 色: '😍', 花痴: '😍', 亲亲: '😘', 亲: '😘',
    害羞: '😊', 微笑: '🙂', 可爱: '🥰', 抱抱: '🤗', 求抱抱: '🥺',
    // 哭/难过
    哭: '😭', 大哭: '😭', 泪奔: '😭', 流泪: '😢', 委屈: '🥺', 难过: '😔',
    崩溃: '😩', 抓狂: '😫', 快哭了: '🥺', 没看够: '🥹',
    // 其他情绪
    捂脸: '🤦', 汗: '😅', 尴尬: '😅', 尬笑: '😬', 饱了: '😌', 无语: '😑',
    白眼: '🙄', 鄙视: '😒',
    晕: '😵', 困: '😴', 生病: '🤒', 吓: '😱', 怒: '😠', 生气: '😠',
    震惊: '😲', 惊呆: '😮', 恐惧: '😨', 撇嘴: '😕', 思考: '🤔', 什么: '🤨',
    注意: '⚠️', 飞吻: '😘',
    酷: '😎', 机智: '🤓', 馋: '😋', 舔屏: '😋', 嘘: '🤫',
    // 动作/道具
    打脸: '🖐', 重拳出击: '👊', 顶帖: '🔝', 吃瓜: '🍉', 耶: '✌️', ok: '👌', OK: '👌', 握手: '🤝',
    祈祷: '🙏', 加油: '💪', 干杯: '🍻', 啤酒: '🍺', 咖啡: '☕', 蛋糕: '🎂',
    红包: '🧧', 礼物: '🎁', 音乐: '🎵', 火: '🔥', 星星: '⭐', 皇冠: '👑',
    钻石: '💎', 太阳: '☀️', 月亮: '🌙',
    // 提示/强调
    灵机一动: '💡', 灵光一闪: '✨', 疑问: '❓', 问号: '❓', 666: '🎉', 庆祝: '🎉'
  };
  const DM_TOKEN = /\[([^[\]]{1,8})\]/g;
  // 主用 Fluent Emoji 3D（assets/emoji3d），缺失时退回 Twemoji（assets/emoji）。
  const DM_EMOJI_3D = 'assets/emoji3d/';
  const DM_EMOJI_TW = 'assets/emoji/';

  /** emoji 字符 → Twemoji 文件名（去掉 FE0F，码点用 - 连接）。 */
  function dmEmojiFile(char) {
    const out = [];
    for (const ch of char) {
      const cp = ch.codePointAt(0);
      if (cp === 0xFE0F) continue;
      out.push(cp.toString(16));
    }
    return out.join('-');
  }

  /** 把 [xxx] 占位符换成表情图片，其余原样输出（用 DOM 节点，不拼 innerHTML）。 */
  function renderDmText(box, text) {
    box.textContent = '';
    let last = 0;
    DM_TOKEN.lastIndex = 0;
    let m = DM_TOKEN.exec(text);
    while (m !== null) {
      if (m.index > last) box.appendChild(document.createTextNode(text.slice(last, m.index)));
      const emoji = DM_EMOJI[m[1]];
      if (emoji) {
        const file = dmEmojiFile(emoji) + '.svg';
        const img = document.createElement('img');
        img.className = 'dm-emoji';
        img.alt = emoji;
        img.decoding = 'async';
        img.src = DM_EMOJI_3D + file;
        // 图片缺失时先退回 Twemoji，再退回系统 emoji 字符，不让它变成破图标
        img.onerror = () => {
          if (img.dataset.fallback !== 'tw') {
            img.dataset.fallback = 'tw';
            img.src = DM_EMOJI_TW + file;
            return;
          }
          const span = document.createElement('span');
          span.className = 'dm-emoji-text';
          span.textContent = emoji;
          img.replaceWith(span);
        };
        box.appendChild(img);
      } else {
        box.appendChild(document.createTextNode(m[0]));
      }
      last = m.index + m[0].length;
      m = DM_TOKEN.exec(text);
    }
    if (last < text.length) box.appendChild(document.createTextNode(text.slice(last)));
  }
  // 弹幕滚动速度档位：全屏横穿秒数（越小越快），对齐参考项目 快/中/慢 三档
  const DM_SPEED_MS = { fast: 6, medium: 8, slow: 12 };
  const DM_ROWS_OPTIONS = [1, 3, 5];
  const dm = {
    on: store.get('mr.dm', true) !== false,
    size: store.get('mr.dmSize', 'm'),
    opacity: (() => {
      const v = Number(store.get('mr.dmOpacity', 0.9));
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.9;
    })(),
    // 同时显示行数与滚动速度（设置页可调，播放器实时生效）
    rows: (() => {
      const n = Number(store.get('mr.dmRows', 3));
      return DM_ROWS_OPTIONS.includes(n) ? n : 3;
    })(),
    speed: (() => {
      const s = store.get('mr.dmSpeed', 'medium');
      return DM_SPEED_MS[s] ? s : 'medium';
    })(),
    items: [], idx: 0, last: 0, lanes: [], token: 0,
    raf: 0, notice: '',
    // 内存弹幕缓存：随视频预热窗口预取后两集，换集时命中直接用，不必等接口回来。
    // 只留最近 8 集，防止长时间追剧内存上涨。
    cache: new Map(), awaitMeta: false, awaitMetaAt: 0
  };
  const DM_CACHE_MAX = 8;

  const dmFontPx = () => DM_SIZES[dm.size] || DM_SIZES.m;

  /**
   * 新集元数据就绪：把时间轴对齐到新集的起点，恢复投放。
   * 关键：不清屏。上一集尾部的弹幕让它们在 DOM 里自然飞完，
   * 新弹幕从新时间点接上，换集不会「黑一下」。
   */
  function dmAlign() {
    dm.awaitMeta = false;
    const t = video.currentTime || 0;
    dm.idx = dmSeekIndex(t);
    dm.last = t;
  }

  function dmClear() {
    const layer = $('dmLayer');
    if (layer) layer.innerHTML = '';
    dm.lanes = [];
  }

  /** 二分找第一个 time >= t 的下标（跳转后重新定位）。 */
  function dmSeekIndex(t) {
    let lo = 0;
    let hi = dm.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dm.items[mid].time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * 弹幕离屏移除：绑定动画 finished，暂停播放时动画 pause，finished 不会完成，
   * 弹幕就会真正定格在画面上（setTimeout 是墙钟，暂停时仍会把弹幕移除掉）。
   * 拿不到动画才退回 setTimeout。
   */
  function dmArmRemoval(node, fallbackMs) {
    requestAnimationFrame(() => {
      const anims = node.getAnimations ? node.getAnimations() : [];
      if (anims.length && anims[0].finished) {
        anims[0].finished.then(() => node.remove()).catch(() => {});
        if (video.paused) anims.forEach((a) => { try { a.pause(); } catch (_) {} });
      } else {
        setTimeout(() => node.remove(), fallbackMs);
      }
    });
  }

  /** 视频暂停/恢复时，冻结/继续画面上所有在飞的弹幕动画。 */
  function dmFreeze(freeze) {
    const layer = $('dmLayer');
    if (!layer) return;
    for (const node of layer.children) {
      const anims = node.getAnimations ? node.getAnimations() : [];
      for (const a of anims) {
        try { if (freeze) a.pause(); else a.play(); } catch (_) {}
      }
    }
  }

  function dmEmit(item) {
    const layer = $('dmLayer');
    if (!layer || !layer.clientWidth) return;
    const now = performance.now();
    const el2 = document.createElement('span');
    renderDmText(el2, item.text);
    el2.style.color = item.color || '#FFFFFF';
    el2.style.fontSize = dmFontPx() + 'px';
    el2.style.opacity = String(dm.opacity);

    if (item.mode === 'top' || item.mode === 'bottom') {
      el2.className = 'dm-item dm-fixed';
      el2.style.top = item.mode === 'top' ? '10%' : '';
      if (item.mode === 'bottom') el2.style.bottom = '18%';
      layer.appendChild(el2);
      dmArmRemoval(el2, 4400);
      return;
    }

    el2.className = 'dm-item';
    const h = dmFontPx() + 10;
    // 用户设定行数优先；同时不超过上半屏可容纳的轨道数（别挡字幕和底部控件）
    const cap = Math.max(1, Math.min(6, Math.floor((layer.clientHeight * 0.45) / h)));
    const lanes = Math.min(dm.rows, cap);
    if (dm.lanes.length !== lanes) dm.lanes = new Array(lanes).fill(0);

    let lane = -1;
    for (let i = 0; i < lanes; i++) {
      if (dm.lanes[i] <= now) { lane = i; break; }
    }
    if (lane < 0) return;          // 轨道占满就丢弃，宁可少一条也不重叠

    el2.style.top = (DM_TOP + lane * h) + 'px';
    layer.appendChild(el2);
    const w = el2.offsetWidth || item.text.length * dmFontPx();
    const crossSec = DM_SPEED_MS[dm.speed] || DM_SPEED_MS.medium;
    const speed = Math.max(80, layer.clientWidth / crossSec);   // px/s，按设定档位横穿一屏
    const dur = (layer.clientWidth + w + 24) / speed;
    dm.lanes[lane] = now + ((w + 24) / speed) * 1000;

    el2.style.transform = 'translateX(' + layer.clientWidth + 'px)';
    requestAnimationFrame(() => {
      el2.style.transition = 'transform ' + dur.toFixed(2) + 's linear';
      el2.style.transform = 'translateX(' + (-w - 24) + 'px)';
    });
    dmArmRemoval(el2, dur * 1000 + 200);
  }

  function dmTick() {
    dm.raf = requestAnimationFrame(dmTick);
    if (!dm.on || player.hidden || !dm.items.length) return;
    const t = video.currentTime;
    if (dm.awaitMeta) {
      // 换集后 video 还没切源：currentTime 仍是上一集的旧值。
      // 此帧先不投放，也不清屏——等 loadedmetadata 里 dmAlign() 把时间轴对齐到新集。
      // 上一集最后的弹幕继续飘完，视觉上连贯。
      if (Date.now() - dm.awaitMetaAt < 15000) return;
      dm.awaitMeta = false;          // 兜底：元数据始终不来也不能卡死弹幕
      dm.idx = dmSeekIndex(t);
    } else if (t < dm.last - 1 || t > dm.last + 2.5) {
      // 同一集内用户主动拖进度条/回退（或标签页挂起后回来）才清屏
      dmClear();
      dm.idx = dmSeekIndex(t);
    }
    if (!video.paused) {
      while (dm.idx < dm.items.length && dm.items[dm.idx].time <= t) {
        dmEmit(dm.items[dm.idx]);
        dm.idx += 1;
      }
    }
    dm.last = t;
  }

  /** 弹幕内存缓存：把结果按 vid 存起来，换集命中即秒切。 */
  function dmCachePut(vid, items, notice) {
    dm.cache.delete(vid);
    dm.cache.set(vid, { items, notice: notice || '' });
    while (dm.cache.size > DM_CACHE_MAX) dm.cache.delete(dm.cache.keys().next().value);
  }

  /** 预取后续几集弹幕：只写内存缓存，不碰当前正在显示的 dm.items，保证当前集连贯。 */
  async function prefetchDanmaku(vids) {
    if (!dm.on || !detail.seriesId) return;
    for (const vid of vids || []) {
      if (!vid || dm.cache.has(vid)) continue;
      try {
        const r = await api('/danmaku', { series_id: detail.seriesId, vid, limit: 1200 });
        if (!r || r.success !== true || !Array.isArray(r.items)) continue;
        dmCachePut(vid, r.items, r.notice);
      } catch (e) {
        // 预取失败不影响播放：真点开那一集时 loadDanmaku 会重新拉
      }
    }
  }

  /**
   * 进入某集时切换弹幕。
   * 连贯性：换集不清屏——已在屏幕上的弹幕让它们自然飞完（约 8 秒），
   * 新集的弹幕从当前时间点继续投。只有用户主动拖进度条才 dmClear。
   * 缓存命中时用内存里的 items，不等接口；未命中才异步拉，拉到后再对齐时间轴。
   */
  async function loadDanmaku(vid) {
    dm.token += 1;
    const token = dm.token;
    dm.notice = '';
    // 换集：先冻住投放，等新集 loadedmetadata 时把时间轴对齐（见 dmAlign）；
    // 期间上一集的弹幕继续自然飞完，不清屏。
    dm.awaitMeta = true;
    dm.awaitMetaAt = Date.now();
    if (!dm.on || !vid || !detail.seriesId) return;

    const hit = dm.cache.get(vid);
    if (hit) {
      dm.items = hit.items;
      dm.notice = hit.notice;
      return;                    // 命中缓存：零等待、零清屏
    }

    // 未命中：先保留上一集还在飞的弹幕，接口回来后再换数据源
    try {
      const r = await api('/danmaku', { series_id: detail.seriesId, vid, limit: 1200 });
      if (token !== dm.token) return;
      if (!r || r.success !== true) {
        dm.notice = (r && (r.error || r.notice)) || '弹幕接口不可用';
        toast(dm.notice, 2800);
        return;
      }
      const items = Array.isArray(r.items) ? r.items : [];
      dmCachePut(vid, items, r.notice);
      dm.items = items;
      if (r.notice) dm.notice = r.notice;
      if (!dm.items.length && !dm.awaitMeta) toast(r.notice || '本集暂无弹幕');
    } catch (e) {
      if (token === dm.token) dm.notice = '弹幕加载失败';
    }
  }

  function updateDmBtn() {
    const b = $('dmBtn');
    if (!b) return;
    b.classList.toggle('is-off', !dm.on);
    b.title = dm.on ? '弹幕：开（点击关闭）' : '弹幕：关（点击开启）';
  }

  function setDanmaku(on) {
    dm.on = !!on;
    store.set('mr.dm', dm.on);
    updateDmBtn();
    if (!dm.on) { dmClear(); dm.items = []; }
    else if (!player.hidden && currentEp()) loadDanmaku(currentEp().vid);
    renderToolsMenu();
    toast(dm.on ? '弹幕已开启' : '弹幕已关闭');
  }

  function setDmSize(size) {
    dm.size = DM_SIZES[size] ? size : 'm';
    store.set('mr.dmSize', dm.size);
    renderToolsMenu();
    toast('弹幕字号：' + ({ s: '小', m: '中', l: '大' }[dm.size]));
  }

  /** 拖动透明度滑轨时实时生效：不重建菜单（否则会打断拖动），只改状态+已上屏弹幕。 */
  function setDmOpacityLive(value) {
    const v = Number(value);
    dm.opacity = Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.9;
    store.set('mr.dmOpacity', dm.opacity);
    const layer = $('dmLayer');
    if (layer) for (const n of layer.children) n.style.opacity = String(dm.opacity);
  }

  function setDmOpacity(value) {
    setDmOpacityLive(value);
    renderToolsMenu();
    toast('弹幕透明度：' + Math.round(dm.opacity * 100) + '%');
  }

  function setDmRows(value) {
    const n = Number(value);
    dm.rows = DM_ROWS_OPTIONS.includes(n) ? n : 3;
    dm.lanes = [];                       // 行数变了，重建轨道避免旧状态串位
    store.set('mr.dmRows', dm.rows);
    renderToolsMenu();
    toast('弹幕行数：' + dm.rows + ' 行');
  }

  function setDmSpeed(value) {
    dm.speed = DM_SPEED_MS[value] ? value : 'medium';
    store.set('mr.dmSpeed', dm.speed);
    renderToolsMenu();
    toast('弹幕速度：' + ({ fast: '快', medium: '中', slow: '慢' }[dm.speed]));
  }

  requestAnimationFrame(dmTick);

  /* ---------------- 播放器交互 ---------------- */
  function showControls() {
    if (play.locked) return;   // 锁定时不呼出控制栏，也不启动 idle 计时
    player.classList.remove('idle');
    clearTimeout(play.idleTimer);
    play.idleTimer = setTimeout(() => {
      if (!video.paused) {
        player.classList.add('idle');
        closePanels();       // 控制栏都藏了，面板也别单独留着
      }
    }, 2600);
  }

  // 常驻事件同时挂在两个 <video> 上；e.target 不是当前激活元素的事件一律丢弃。
  // 这样换集时交换 video/videoBack 引用即可，不必重新解绑、重绑 8 类事件。
  const isActive = (e) => e.target === video;
  function onVideoTimeUpdate(e) {
    if (!isActive(e) || play.seekDragging) return;
    const d = video.duration || 0;
    const pct = d ? (video.currentTime / d) * 100 : 0;
    $('seekPlayed').style.width = pct + '%';
    $('seekKnob').style.left = pct + '%';
    $('timeLabel').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
  }
  function onVideoProgress(e) {
    if (!isActive(e)) return;
    const d = video.duration || 0;
    if (!d || !video.buffered.length) return;
    $('seekBuffer').style.width = ((video.buffered.end(video.buffered.length - 1) / d) * 100) + '%';
  }
  function onVideoPlay(e) {
    if (!isActive(e)) return;
    $('bigPlay').classList.add('hide'); showControls();
    dmFreeze(false);   // 恢复播放：画面上冻住的弹幕继续飞
    preloadNextEpisode();   // 当前集开播后才预载下一集，不抢取址队列
  }
  function onVideoPause(e) {
    if (!isActive(e)) return;
    $('bigPlay').classList.remove('hide'); player.classList.remove('idle'); saveProgress();
    dmFreeze(true);    // 暂停播放：弹幕动画一起冻结，不再滚
  }
  function onVideoEnded(e) {
    if (!isActive(e)) return;
    saveProgress(true);    // ended 时 currentTime 已到末尾，forced 存最后一帧位置
    nextEpisode(true);
  }
  function onVideoClick(e) {
    if (!isActive(e)) return;
    // 刚才只是「点外面收面板」，不要顺带暂停
    if (play.panelSwallow) { play.panelSwallow = false; return; }
    // 长按三倍速结束后浏览器还会补一个 click，这里吞掉，否则会顺带暂停
    if (play.holdFired) { play.holdFired = false; return; }
    if (play.locked) { flashUnlock(); return; }   // 锁定：点画面不暂停，只露出解锁条
    if (video.paused) video.play().catch(() => {});
    else { video.pause(); }
    showControls();
  }
  /* 备用元素静音守卫：它只该在后台「静音解码」，任何时候开始有声播放都说明
     状态串了（iOS / 微信内置上 pause() 有延迟、延后的 play() 会迟到生效）。
     一旦发现非当前元素在出声，立刻掐掉，宁可少一次预载也不要两个声音。 */
  function onBackPlayGuard(e) {
    const t = e.target;
    if (t === video) return;   // 当前集，正常播
    if (t.muted) return;       // 静音踢帧，允许
    t.muted = true;
    t.pause();
  }
  for (const el of [video, videoBack]) {
    el.addEventListener('timeupdate', onVideoTimeUpdate);
    el.addEventListener('progress', onVideoProgress);
    el.addEventListener('play', onVideoPlay);
    el.addEventListener('play', onBackPlayGuard);
    el.addEventListener('pause', onVideoPause);
    el.addEventListener('ended', onVideoEnded);
    el.addEventListener('click', onVideoClick);
  }

  $('bigPlay').addEventListener('click', () => video.play().catch(() => {}));
  player.addEventListener('mousemove', showControls);
  player.addEventListener('touchstart', showControls, { passive: true });

  const seek = $('seek');
  function seekTo(clientX) {
    const rect = seek.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const d = video.duration || 0;
    if (d) {
      video.currentTime = ratio * d;
      $('seekPlayed').style.width = ratio * 100 + '%';
      $('seekKnob').style.left = ratio * 100 + '%';
    }
  }
  seek.addEventListener('pointerdown', (e) => { play.seekDragging = true; seek.setPointerCapture(e.pointerId); seekTo(e.clientX); });
  seek.addEventListener('pointermove', (e) => { if (play.seekDragging) seekTo(e.clientX); });
  seek.addEventListener('pointerup', (e) => { play.seekDragging = false; seekTo(e.clientX); saveProgress(); });

  /* 播放器内选集面板：与详情页一致，每 50 集分卷，默认定位到正在播的集 */
  let epSheetPage = 0;
  function renderEpSheet() {
    const grid = $('epSheetGrid');
    if (!grid) return;
    grid.innerHTML = '';
    const eps = detail.episodes || [];
    if (!eps.length) return;
    const pages = $('epSheetPages');
    const pageCount = Math.ceil(eps.length / EP_PAGE_SIZE);
    if (pageCount > 1) {
      // 首次打开定位到当前播放集所在分卷；之后沿用用户选的分卷
      if (grid.dataset.init !== '1') {
        epSheetPage = Math.min(pageCount - 1, Math.floor((play.index - 1) / EP_PAGE_SIZE));
        grid.dataset.init = '1';
      }
      if (epSheetPage >= pageCount) epSheetPage = 0;
      pages.hidden = false;
      pages.innerHTML = '';
      for (let p = 0; p < pageCount; p++) {
        const from = p * EP_PAGE_SIZE + 1;
        const to = Math.min((p + 1) * EP_PAGE_SIZE, eps.length);
        const tab = el('button', 'ep-page' + (p === epSheetPage ? ' on' : ''), `第${from}-${to}集`);
        tab.addEventListener('click', () => { epSheetPage = p; renderEpSheet(); });
        pages.appendChild(tab);
      }
    } else {
      pages.hidden = true;
    }
    const from = epSheetPage * EP_PAGE_SIZE;
    eps.slice(from, from + EP_PAGE_SIZE).forEach((ep) => {
      const b = el('button', 'ep' + (ep.index === play.index ? ' playing' : ''), String(ep.index));
      b.addEventListener('click', () => {
        $('epSheet').hidden = true;
        playEpisode(ep.index);
      });
      grid.appendChild(b);
    });
    $('epSheetTitle').textContent = `选集（共 ${eps.length} 集）`;
    if (pageCount > 1) $('epSheetTitle').textContent += ` · 第${epSheetPage + 1}/${pageCount}页`;
    const cur = grid.querySelector('.ep.playing');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'center' });
  }

  /* 播放器浮层（工具 / 清晰度 / 选集）统一收放：
     点面板外面、点画面、控制栏自动隐藏、或放着不动 8 秒，都会自己收起，
     不需要再点一次按钮。 */
  const PANELS = ['toolsMenu', 'qualityMenu', 'epSheet'];
  const PANEL_TOGGLES = '#toolsBtn, #qualityBtn, #epBtn';
  let panelTimer = 0;

  function anyPanelOpen() {
    return PANELS.some((id) => !$(id).hidden);
  }

  function closePanels(except) {
    let closed = false;
    for (const id of PANELS) {
      if (id === except) continue;
      const box = $(id);
      if (!box.hidden) { box.hidden = true; closed = true; }
    }
    if (closed) clearTimeout(panelTimer);
    return closed;
  }

  /** 面板开着时续命：任何操作都从这一刻重新计 8 秒。 */
  function keepPanelAlive() {
    clearTimeout(panelTimer);
    panelTimer = setTimeout(() => { closePanels(); }, 8000);
  }

  $('epBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const sheet = $('epSheet');
    if (sheet.hidden) { renderEpSheet(); sheet.hidden = false; keepPanelAlive(); }
    else sheet.hidden = true;
  });
  $('epSheetClose').addEventListener('click', () => { $('epSheet').hidden = true; });
  $('prevEp').addEventListener('click', () => { if (play.index > 1) playEpisode(play.index - 1); else toast('已经是第一集'); });
  $('nextEp').addEventListener('click', () => nextEpisode(false));
  $('qualityBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('qualityMenu');
    m.hidden = !m.hidden;
    if (!m.hidden) { closePanels('qualityMenu'); keepPanelAlive(); }
  });
  $('toolsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('toolsMenu');
    renderToolsMenu();
    m.hidden = !m.hidden;
    if (!m.hidden) { closePanels('toolsMenu'); keepPanelAlive(); }
  });
  $('lockBtn').addEventListener('click', (e) => { e.stopPropagation(); setLocked(true); });
  $('unlockBtn').addEventListener('click', (e) => { e.stopPropagation(); setLocked(false); });

  // 点面板外面就收起；点在画面上时顺手吞掉随后的 click，
  // 否则「关面板」会连带把视频暂停（用户只想把面板收起来）。
  document.addEventListener('pointerdown', (e) => {
    if (!anyPanelOpen()) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest(PANEL_TOGGLES) || t.closest('#toolsMenu, #qualityMenu, #epSheet')) {
      keepPanelAlive();      // 在面板里操作不算「离开」，重新计时
      return;
    }
    if (t.closest('#video')) play.panelSwallow = true;
    closePanels();
  }, true);
  // 旋转后宽高依赖容器尺寸：窗口尺寸/全屏变化都要重算
  window.addEventListener('resize', () => { if (!player.hidden) applyView(); });
  function updateFsBtn() {
    const v = $('video');
    // 标准全屏 / iOS 原生 video 全屏 / iOS 伪全屏
    const on = !!(document.fullscreenElement || (v && v.webkitDisplayingFullscreen)
      || player.classList.contains('ios-fs'));
    $('fsBtn').classList.toggle('is-fs', on);
    $('fsBtn').title = on ? '退出全屏' : '全屏';
  }
  const onFsChange = () => {
    updateFsBtn();
    if (!player.hidden) applyView();
    else if (!document.fullscreenElement && !player.classList.contains('ios-fs')) {
      // 全屏已退出但播放器已关：内联旋转样式可能残留，一并清掉，
      // 否则退回上一页再进来画面还卡在横屏
      video.style.width = '';
      video.style.height = '';
      video.style.transform = '';
    }
  };
  document.addEventListener('fullscreenchange', onFsChange);

  /** 绑定 iOS 原生全屏进出事件。
   *
   *  必须能对新元素重复调用：seamless 换集会把 video / videoBack 两个 <video>
   *  的元素身份互换，原来只对初始那个元素绑一次，互换后新元素上没有监听，
   *  全屏进出（包括 iOS 自己把元素踢出全屏）就收不到通知，
   *  fsBtn 状态和 nativeFsWant 都会失真。这里用属性打标记，重复调用不会叠加监听。 */
  function bindNativeFsEvents(el) {
    if (!el || el.__fsBound) return;
    el.__fsBound = true;
    el.addEventListener('webkitbeginfullscreen', onFsChange);
    el.addEventListener('webkitendfullscreen', onFsChange);
    // 用户主动退出全屏（点系统左上角的「完成」）时要清掉 nativeFsWant，
    // 否则下次换集还会自作主张重进全屏。但换集期间我们自己调
    // webkitExitFullscreen 也会触发这个事件，那种情况不能清——
    // 用 nativeFsSwitching 窗口区分。
    el.addEventListener('webkitendfullscreen', () => {
      if (nativeFsSwitching) return;
      nativeFsWant = false;
    });
  }

  function withNativeFsSwitch(fn) {
    nativeFsSwitching = true;
    try { fn(); } finally {
      setTimeout(() => { nativeFsSwitching = false; }, 1200);
    }
  }
  bindNativeFsEvents($('video'));
  bindNativeFsEvents($('videoBack'));
  // iPhone / iPad Safari：标准 Fullscreen API 不可用。
  //
  // 2026-12-15 重要变更：原来这里走 video 的 webkitEnterFullscreen()（原生视频全屏），
  // 它会把 <video> 单独拎进 iOS 系统播放器，整个 DOM 被排除在外——弹幕层 #dmLayer、
  // 下一集提示 #nextSeasonBox、自定义控制栏全部消失，用户看到的就是
  // 「全屏后没有弹幕、也无法自动连播」。
  //
  // 现在改成 CSS 伪全屏：.player 本来就是 position:fixed;inset:0，再加 ios-fs 类
  // 提层级、用 100dvh 处理 iOS 地址栏，DOM 完整保留，弹幕和连播都正常。
  // 代价是浏览器地址栏无法完全隐藏（iOS 不允许），但这远好过丢掉两个核心功能。
  const isIOSDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /** 是否运行在 iOS「添加到主屏幕」的 standalone 模式里。
   *  这个模式下浏览器没有地址栏，伪全屏就是真全屏。 */
  const isStandalone = () => (window.navigator.standalone === true)
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

  /** 进入 iOS 伪全屏（可选方案，见 fsMode 说明）。 */
  function enterIosFs() {
    player.classList.add('ios-fs');
    document.body.classList.add('ios-fs-lock');
    // standalone 模式下没有地址栏可收，也不需要滚动触发；
    // 浏览器内则滚一下尽量把地址栏顶上去。
    // scrollTo 在个别 iOS 版本会抛异常，别让它中断后面的尺寸重算。
    if (!isStandalone()) {
      try { window.scrollTo(0, 1); } catch (e) { /* 忽略 */ }
    }
    updateFsBtn();
    // 伪全屏改了容器尺寸，旋转画面必须按新尺寸重算。
    applyView();
    // 兜底：iOS 上 fixed 定位的元素偶尔要在下一帧再确认一次尺寸。
    requestAnimationFrame(() => { if (player.classList.contains('ios-fs')) applyView(); });
    // Safari 浏览器内首次全屏时提示一次「添加到主屏幕可以真全屏」。
    if (!isStandalone() && store.get('mr.fsTip', '') !== '1') {
      store.set('mr.fsTip', '1');
      setTimeout(() => toast('想全屏无地址栏？Safari 分享 → 添加到主屏幕', 4200), 900);
    }
  }

  /** 退出 iOS 伪全屏。 */
  function exitIosFs() {
    player.classList.remove('ios-fs');
    document.body.classList.remove('ios-fs-lock');
    updateFsBtn();
    applyView();
  }

  /** 调 iOS 原生视频全屏。
   *  这是 iOS 唯一「真全屏」的途径：由系统接管，自动转横屏、自动隐藏状态栏、
   *  没有地址栏和黑边。代价是 <video> 被单独拎进系统播放器，整个 DOM 被排除，
   *  弹幕层和「下一集」提示都不在里面。
   *  自动连播本身仍然生效（ended 事件照常触发 nextEpisode），但换集要改写
   *  video.src + load()，这会让 iOS 自动退出全屏——见 nativeFsResume。 */
  function enterNativeFs(v) {
    if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); return true; } catch (e) { /* 落到返回值 false */ }
    }
    return false;
  }

  /** 原生全屏下换集后要不要自动重进全屏。
   *
   *  原生全屏里自动连播有两个阶段：
   *   1) ended 事件 → nextEpisode(true) 照常触发，这一环没问题；
   *   2) 但新集要 el.src = ... + el.load()，iOS 会把 <video> 踢出系统全屏。
   *  所以「能不能连播」取决于换源后能不能重新进全屏。trySeamless 命中的集
   *  不碰 src，能一路留在全屏里；没命中的就会掉出来。
   *
   *  iOS 只允许在用户手势里调 webkitEnterFullscreen，脚本自动调用会被拒绝，
   *  这是平台限制、绕不过去。所以这里不强求，只在「刚才是原生全屏」时记一个
   *  标记，换集完成后尝试重进一次；成功就继续全屏连播，失败就正常退出——
   *  用户至少看到画面在播，不会卡住。
   */

  /** 换集后调用：如果之前在原生全屏，尝试回到全屏。
   *
   *  iOS 只允许在用户手势里调 webkitEnterFullscreen，脚本自动调用可能被拒。
   *  但实践中「元素此前已因用户手势进过全屏」时成功率明显更高，所以这里
   *  做一次重试阶梯（立即 → 拿到元数据 → 开播后），而不是试一次就放弃。
   *  全部失败才明确告知用户点一下全屏按钮，绝不静默失败。 */
  function nativeFsResume() {
    if (!nativeFsWant) return;
    const v = $('video');
    if (!v) return;
    if (v.webkitDisplayingFullscreen) return;
    if (!detail || !detail.episodes.length) return;

    const tryOnce = () => {
      if (!nativeFsWant) return true;          // 用户已经放弃，停止重试
      if (!v || v !== video) return true;      // 又换集了，交给新一轮
      if (v.webkitDisplayingFullscreen) return true;
      if (enterNativeFs(v)) return true;
      return false;
    };
    // 阶梯：立刻试一次；元数据到了再试；真正开播后再试最后一次。
    setTimeout(tryOnce, 30);
    const onMeta = () => { if (!tryOnce()) setTimeout(tryOnce, 120); };
    if (v.readyState >= 1) onMeta();
    else dynOn(v, 'loadedmetadata', onMeta, { once: true });
    const onPlaying = () => {
      if (tryOnce()) return;
      // 三处都失败：平台确实不让脚本重进全屏，明确告诉用户怎么办。
      if (!nativeFsWant) return;
      nativeFsWant = false;
      toast('已退出全屏，点右下角全屏按钮可继续', 3000);
    };
    dynOn(v, 'playing', onPlaying, { once: true });
  }

  /** iOS 全屏方式，默认 'auto'，按运行环境自动挑最合适的：
   *
   *  - 主屏幕 standalone：没有地址栏、没有工具栏，网页全屏就已经是「真全屏」，
   *    同时 DOM 完整 → 弹幕和自动连播提示都在。这是最优解，优先用它。
   *  - Safari 浏览器内：网页全屏会留着地址栏和底部工具栏（iOS 不允许脚本隐藏），
   *    看起来就像「上下都有问题」。这里用原生全屏才是真的铺满整屏，
   *    代价是 <video> 被系统接管、弹幕看不见（自动连播本身仍在跑）。
   *
   *  也可以手动固定：'native' 一律原生，'web' 一律网页。 */
  const fsMode = () => {
    const fixed = store.get('mr.fsMode', 'auto');
    if (fixed === 'native' || fixed === 'web') return fixed;
    return isStandalone() ? 'web' : 'native';
  };

  $('fsBtn').addEventListener('click', (ev) => {
    // 阻止冒泡：播放器容器上有「点画面暂停」的处理，全屏按钮不该触发它
    ev.stopPropagation();
    const v = $('video');
    if (isIOSDevice()) {
      if (fsMode() === 'web') {
        // 网页伪全屏：DOM 完整，弹幕/连播提示都在，但不是系统级真全屏
        if (player.classList.contains('ios-fs')) {
          exitIosFs();
          toast('已退出全屏', 1200);
        } else {
          enterIosFs();
          if (isStandalone()) toast('已全屏', 1200);
        }
        return;
      }
      // 原生全屏（默认）：真全屏、自动转横屏
      if (v && v.webkitDisplayingFullscreen) {
        nativeFsWant = false;    // 用户主动退出，换集后别再自动重进
        try { v.webkitExitFullscreen(); } catch (e) { /* 忽略 */ }
        return;
      }
      if (enterNativeFs(v)) { nativeFsWant = true; return; }
      {
        // 极少数情况下 webkitEnterFullscreen 不可用（如还没拿到元数据），
        // 退回网页全屏，至少不是点了没反应。
        toast('视频还没准备好，先用网页全屏', 1800);
        enterIosFs();
      }
      return;
    }
    // 标准 Fullscreen API（Chrome / Edge / Android / iPadOS 桌面模式）
    if (document.fullscreenElement) {
      const p = document.exitFullscreen();
      if (p && p.catch) p.catch(() => {});
      toast('已退出全屏');
    } else if (player.requestFullscreen) {
      const p = player.requestFullscreen();
      if (p && p.then) {
        p.then(() => toast('已进入全屏'))
         .catch(() => {
           if (v && typeof v.webkitEnterFullscreen === 'function') {
             try { v.webkitEnterFullscreen(); return; } catch (e) { /* 落到提示 */ }
           }
           toast('浏览器拒绝全屏，请再点一次');
         });
      }
    } else if (v && typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); } catch (e) { toast('视频还没准备好，稍后再试全屏'); }
    } else {
      toast('当前浏览器不支持全屏');
    }
  });
  $('dmBtn').addEventListener('click', (e) => { e.stopPropagation(); setDanmaku(!dm.on); });
  $('playerBack').addEventListener('click', closePlayer);

  document.addEventListener('keydown', (e) => {
    if (player.hidden) return;
    // 锁定状态只认 Esc（解锁），避免躺着看时压到键盘误操作
    if (play.locked) {
      if (e.key === 'Escape') setLocked(false);
      return;
    }
    if (e.key === 'Escape') closePlayer();
    if (e.code === 'Space') { e.preventDefault(); video.paused ? video.play() : video.pause(); }
    if (e.key === 'ArrowRight') video.currentTime += 5;
    if (e.key === 'ArrowLeft') video.currentTime -= 5;
  });


  /* ---------------- 初始化 ----------------
     原来写在 app.js 的 boot() 里；现在播放器按需加载，加载完成后自己初始化一次
     （恢复上次的清晰度/倍速/画面设置/音量，绑定离开页面时保存进度）。 */
  const savedQ = store.get('mr.quality', '');
  if (savedQ && QUALITIES.includes(savedQ)) play.quality = savedQ;
  const savedSpeed = Number(store.get('mr.speed', 1));
  if (RATES.includes(savedSpeed)) play.speed = savedSpeed;
  $('qualityBtn').textContent = play.quality.replace('p', 'P');
  updateDmBtn();
  updateFsBtn();
  loadView();
  applyView();
  updateSleepBadge();
  play.crossSeason = store.get('mr.crossSeason', false) === true;
  renderToolsMenu();
  const savedVol = Number(store.get('mr.vol', NaN));
  if (savedVol >= 0 && savedVol <= 1) {
    video.volume = savedVol;
    videoBack.volume = savedVol;
  }
  for (const vd of [video, videoBack]) {
    vd.addEventListener('volumechange', (e) => {
      if (e.target !== video || video.muted) return;
      store.set('mr.vol', video.volume);
    });
  }
  window.addEventListener('beforeunload', saveProgress);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });

  return { playEpisode, closePlayer, saveProgress };
};
