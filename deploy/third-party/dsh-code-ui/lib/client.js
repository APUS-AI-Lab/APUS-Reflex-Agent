// Browser half of dsh-code-ui — standard bundle plugin.
// Hand-written JS, no build. Registered via __ModuleLoader__; host RPC goes
// through the official Typert Remote channel "/api" (namespace dsh-code-ui).
window.__ModuleLoader__.load({
  id: "dsh-code-ui",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    // 宿主种子模块（与 react 同级，所有 client bundle 可 require）：用和其他卡片同款的 chevron 图标
    let IconChevronDown = null;
    try {
      const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
      if (primitives && primitives.IconChevronDownOutline14) IconChevronDown = primitives.IconChevronDownOutline14;
    } catch (e) {}

    function __apply(ctx) {
// --- begin original apply body ---

    /* ============ §1 依赖与服务 ============ */
    const { rpc } = (ctx.get('connection') || {});
    // connection.rpc.call 返回 DSH 的 RpcResult 封套（{ ok: true, value } / { ok: false, error }），
    // 协议失败不会 reject（只有传输层 HTTP 失败才 throw）。这里统一解包成「裸值」，
    // 协议错误折叠为 { error: message }，让下方各调用点沿用自己的 res.error 判断
    // （对齐 dsh-updater 的 res.ok / res.value 消费约定）。
    // 端点名映射：方法只收单个 args 对象（Typert Remote SRC 约定：参数名即 wire 字段名），
    // 所以 payload 再包一层 { args: payload } 作为 wire 字段的值。
    function callHost(endpoint, payload) {
      if (store.sessionId && !payload?.sessionId) payload = { ...payload, sessionId: store.sessionId }
      return rpc.call('/api', 'dsh-code-ui/' + endpoint, { args: payload === undefined ? {} : { args: payload } })
        .then((res) => {
          if (!res || typeof res !== 'object') return { error: 'RPC 返回异常' }
          if (res.ok === false) {
            const e = res.error || {}
            return { error: e.message || e.code || 'RPC 调用失败' }
          }
          const v = res.value
          if (v && typeof v === 'object' && v.error) return v
          return v == null ? {} : v
        })
        .catch((err) => ({ error: (err && err.message) ? err.message : String(err) }))
    }
    const slots = ctx.get('slots');
    if (slots === undefined) return
    const timer = ctx.get('timer')
    // 宿主主题服务（cordis 键 theme，0.1.5-rc.2 起）：snapshot.active.colorScheme 是当前
    // 明暗权威，theme/change 事件（上方已监听）驱动重渲染；老宿主缺失时各处回退 body 属性
    const themeService = ctx.get('theme')
    const h = React.createElement
    const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1200
    const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800

    /* ============ §2 样式注入 ============ */
    ctx.on('theme/change', () => { emit() })
    ctx.effect(() => { const tag = document.createElement('style'); tag.setAttribute('data-plugin', 'dsh-code-ui'); tag.textContent = `
      .cdex-modebar{position:fixed;z-index:10005;display:flex;gap:2px;background:var(--dsw-alias-bg-overlay,#252526);border:1px solid var(--dsw-alias-border-l2,#454545);border-radius:20px;padding:3px;box-shadow:0 6px 20px rgba(0,0,0,.45);pointer-events:auto;user-select:none;}
      .cdex-mode-grip{display:flex;align-items:center;padding:0 4px 0 8px;color:var(--dsw-alias-label-secondary,#6f6f6f);cursor:grab;font-size:14px;}
      .cdex-mode-grip:active{cursor:grabbing;}
      .cdex-mode-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#9d9d9d);padding:6px 16px;border-radius:16px;cursor:pointer;font-size:12.5px;font-weight:500;white-space:nowrap;}
      .cdex-mode-tab.active{background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);}
      .cdex-mode-tab:hover:not(.active){color:var(--dsw-alias-label-primary,#ffffff);}
      .cdex-workbench{position:fixed;z-index:10000;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);font-family:-apple-system,'Segoe UI',system-ui,sans-serif;font-size:13px;pointer-events:auto;overflow:hidden;}
      .cdex-top{display:flex;align-items:center;height:34px;background:var(--dsw-alias-bg-layer-2,#323233);padding:0 10px;gap:8px;user-select:none;cursor:move;}
      .cdex-top-title{font-weight:600;color:var(--dsw-alias-label-primary,#cccccc);}
      .cdex-top-spacer{flex:1;}
      .cdex-top-hint{color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:12px;}
      .cdex-main{display:flex;flex:1;min-height:0;}
      .cdex-activitybar{width:48px;background:var(--dsw-alias-bg-layer-1,#1b1b1f);display:flex;flex-direction:column;align-items:center;padding:6px 0;}
      .cdex-abar-btn{width:40px;height:40px;display:flex;align-items:center;justify-content:center;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#9d9d9d);font-size:20px;border-radius:6px;cursor:pointer;margin:2px 0;position:relative;}
      .cdex-abar-btn:hover{color:var(--dsw-alias-label-primary,#ffffff);}
      .cdex-abar-btn.active{color:var(--dsw-alias-label-primary,#ffffff);}
      .cdex-abar-btn.active::before{content:'';position:absolute;left:0;top:8px;bottom:8px;width:2px;background:var(--cdex-accent-bg,#0f1115);border-radius:1px;}
      .cdex-abar-spacer{flex:1;}
      .cdex-sidebar{width:264px;background:var(--dsw-specific-sidebar-fill,#252526);display:flex;flex-direction:column;min-height:0;position:relative;}
      .cdex-sb-resize{position:absolute;right:-3px;top:0;bottom:0;width:7px;cursor:col-resize;z-index:5;}
      .cdex-sb-resize:hover{background:var(--dsw-alias-interactive-bg-hover,#3a3a41);}
      .cdex-sidebar-head{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,#bbbbbb);}
      .cdex-sidebar-head > span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}
      .cdex-sidebar-head > :last-child{flex:none;}
      /* 收起后的展开把手：贴在原侧栏位置，» 一眼可见 */
      .cdex-sb-expand{width:18px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;cursor:pointer;color:var(--dsw-alias-label-secondary,#9d9d9d);background:var(--dsw-specific-sidebar-fill,#252526);border-right:1px solid var(--dsw-alias-border-l1,#333333);font-size:15px;user-select:none;}
      .cdex-sb-expand:hover{color:var(--dsw-alias-label-primary,#d4d4d4);background:var(--dsw-alias-interactive-bg-hover,#3a3a41);}
      .cdex-tree{flex:1;overflow:auto;padding:4px;}
      .cdex-node{position:relative;display:flex;align-items:center;gap:5px;padding:2px 6px;border-radius:4px;cursor:pointer;white-space:nowrap;color:var(--dsw-alias-label-primary,#cccccc);font-size:13px;}
      .cdex-node:hover{background:var(--dsw-alias-bg-layer-1,#2a2d2e);}
      /* 选中态：专用令牌（浅色下层级灰几乎隐形），底色 + 左缘强调条双保险（照活动栏做法）。
         注意勿用 --cdex-accent-bg 当底色：浅色主题下它是近黑、深色下是白，反着给按钮用的。 */
      /* 选中底色跟随宿主信息蓝令牌（与 dshUI「对话/轨迹」页签同源，宿主换肤自动同步）。
         本地两套主题变量未定义该令牌，运行时从宿主根继承；#4176e6 为宿主无此令牌时的回退。 */
      .cdex-node.active{background:var(--dsw-alias-button-info-fill,#4176e6);color:#ffffff;}
      .cdex-node.active .cdex-arrow,.cdex-node.active .cdex-file,.cdex-node.active .cdex-folder{color:#ffffff;}
      .cdex-node.active::before{content:'';position:absolute;left:0;top:3px;bottom:3px;width:2px;background:#ffffff;border-radius:1px;}
      .cdex-arrow{width:14px;flex:0 0 auto;color:var(--dsw-alias-label-secondary,#888888);text-align:center;font-size:11px;}
      .cdex-folder{color:#dcb67a;}
      .cdex-file{color:var(--dsw-alias-label-primary,#cccccc);}
      .cdex-editor{flex:1;display:flex;flex-direction:column;min-width:0;background:var(--dsw-alias-bg-base,#1e1e1e);}
      .cdex-tabs{display:flex;align-items:center;height:36px;background:var(--dsw-specific-sidebar-fill,#252526);overflow-x:auto;overflow-y:hidden;}
      .cdex-tab{display:flex;align-items:center;gap:6px;padding:0 10px;height:36px;border-right:1px solid var(--dsw-alias-border-l1,#1e1e1e);cursor:pointer;color:var(--dsw-alias-label-secondary,#969696);font-size:13px;white-space:nowrap;background:var(--dsw-alias-bg-layer-1,#2d2d2d);}
      .cdex-tab.active{background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#ffffff);border-top:1px solid var(--cdex-accent-bg,#0f1115);}
      .cdex-tab-close{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#969696);cursor:pointer;font-size:12px;padding:0;}
      .cdex-tab-close:hover{color:var(--dsw-alias-label-primary,#ffffff);}
      .cdex-tab-actions{display:flex;align-items:center;gap:6px;padding:0 8px;}
      .cdex-codearea{flex:1;display:flex;min-height:0;background:var(--dsw-alias-bg-base,#1e1e1e);}
      .cdex-gutter{width:56px;flex:0 0 auto;overflow:hidden;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-secondary,#858585);text-align:right;padding:8px 0;font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:13px;line-height:20px;white-space:pre;user-select:none;}
      .cdex-textarea{flex:1;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);border:none;outline:none;resize:none;padding:8px 14px;font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:13px;line-height:20px;white-space:pre;overflow:auto;}
      /* —— 内联语法高亮 overlay —— */
      .cdex-code-layer{position:relative;flex:1;min-width:0;overflow:hidden;background:var(--dsw-alias-bg-base,#1e1e1e);}
      .cdex-code-pre{position:absolute;inset:0;margin:0;padding:8px 14px;font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:13px;line-height:20px;white-space:pre;color:var(--dsw-alias-label-primary,#d4d4d4);pointer-events:none;overflow:hidden;scrollbar-width:none;}
      .cdex-code-ta{position:absolute;inset:0;width:100%;height:100%;background:transparent;color:transparent;caret-color:var(--dsw-alias-label-primary,#d4d4d4);border:none;outline:none;resize:none;padding:8px 14px;font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:13px;line-height:20px;white-space:pre;overflow:auto;box-sizing:border-box;}
      .cdex-code-ta::selection{background:rgba(107,138,253,.35);}
      .cdx-tk-kw{color:var(--cdex-tk-kw,#c586c0);font-weight:600;}
      .cdx-tk-str{color:var(--cdex-tk-str,#ce9178);}
      .cdx-tk-com{color:var(--cdex-tk-com,#6a9955);font-style:italic;}
      .cdx-tk-num{color:var(--cdex-tk-num,#b5cea8);}
      .cdx-tk-fn{color:var(--cdex-tk-fn,#dcdcaa);}
      .cdx-tk-tag{color:#569cd6;}
      .cdx-tk-props{color:#9cdcfe;}
      .cdx-tk-attr{color:#dcdcaa;}
      .cdx-tk-punc{color:var(--cdex-tk-punc,#808080);}
      .cdx-tk-plain{color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdex-empty{color:var(--dsw-alias-label-secondary,#6f6f6f);padding:16px;font-size:13px;}
      .cdex-empty-hint{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:10px;}
      .cdex-empty-root{color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:12px;margin-bottom:10px;font-family:Consolas,'Cascadia Code',Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-empty-root b{color:var(--dsw-alias-label-primary,#d4d4d4);font-weight:600;}
      /* —— 拖拽分界线时「不折行」：面板拖到多窄都只截断（省略号），绝不把文字竖排成一列 ——
         min-width:0 是必须的配套：nowrap 会把 flex 项的自动最小宽度撑成整行宽，
         不放开自动最小宽度，面板其实拖不窄（等于隐式给自己设了下限）。 */
      .cdex-top-title{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-top-hint{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-top-spacer{min-width:0;}
      .cdex-btn,.cdex-btn-ghost{white-space:nowrap;}
      .cdex-empty{min-width:0;}
      .cdex-statusbar{overflow:hidden;}
      .cdex-statusbar > span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-fp-name{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-aiinput-foot > span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-error{color:var(--dsw-alias-state-error-primary,#f48771);padding:8px;font-size:12px;}
      .cdex-statusbar{display:flex;align-items:center;height:24px;background:var(--dsw-alias-bg-overlay,#252526);color:var(--dsw-alias-label-secondary,#9d9d9d);font-size:12px;padding:0 12px;gap:16px;user-select:none;border-top:1px solid var(--dsw-alias-border-l1,#333333);}
      .cdex-statusbar .cdex-dirty{color:var(--dsw-alias-state-warn-primary,#ffe082);font-weight:600;}
      .cdex-btn{border:1px solid var(--dsw-alias-border-l2,#3e3e42);background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;}
      .cdex-btn:hover{filter:brightness(1.1);}
      .cdex-btn:disabled{opacity:.5;cursor:not-allowed;}
      .cdex-btn-ghost{border:1px solid var(--dsw-alias-border-l1,#3e3e42);background:var(--dsw-alias-bg-layer-2,#3c3c3c);color:var(--dsw-alias-label-primary,#cccccc);border-radius:4px;padding:3px 8px;cursor:pointer;font-size:12px;}
      .cdex-btn-ghost:hover{background:var(--dsw-alias-bg-layer-1,#4a4a4a);}
      .cdex-menu-backdrop{position:fixed;inset:0;z-index:10001;pointer-events:auto;}
      .cdex-menu{position:fixed;z-index:10002;background:var(--dsw-alias-bg-overlay,#252526);border:1px solid var(--dsw-alias-border-l2,#454545);border-radius:6px;padding:4px;min-width:180px;box-shadow:0 8px 24px rgba(0,0,0,.5);max-height:calc(100vh - 24px);overflow-y:auto;}
      .cdex-menu-item{display:flex;gap:8px;align-items:center;padding:7px 10px;border-radius:4px;cursor:pointer;font-size:13px;color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdex-menu-item:hover{background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);}
      .cdex-menu-item.disabled{opacity:.45;cursor:default;}
      .cdex-menu-item.disabled:hover{background:transparent;color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdex-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l2,#454545);}
      .cdex-confirm-list{max-height:160px;overflow-y:auto;margin:8px 0 0;display:flex;flex-direction:column;gap:2px;}
      .cdex-confirm-file{font-size:13px;color:var(--dsw-alias-label-primary,#d4d4d4);padding:2px 0;}
      .cdex-confirm-more{font-size:12px;color:var(--dsw-alias-label-secondary,#9d9d9d);padding:2px 0;}
      .cdex-btn-primary{background:var(--dsw-alias-button-info-fill,#4176e6);color:#ffffff;border-color:transparent;}
      .cdex-modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:10002;pointer-events:auto;}
      .cdex-modal-box{background:var(--dsw-alias-bg-overlay,#252526);border:1px solid var(--dsw-alias-border-l2,#454545);border-radius:8px;padding:16px;width:560px;max-width:92vw;}
      .cdex-modal-title{font-weight:600;margin-bottom:10px;color:var(--dsw-alias-label-primary,#e8e8e8);word-break:break-all;}
      .cdex-textarea2{width:100%;min-height:150px;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);border:1px solid var(--dsw-alias-border-l1,#3e3e42);border-radius:4px;padding:8px;font-family:inherit;font-size:13px;resize:vertical;box-sizing:border-box;}
      .cdex-input{width:100%;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);border:1px solid var(--dsw-alias-border-l1,#3e3e42);border-radius:4px;padding:8px 10px;font-family:inherit;font-size:13px;box-sizing:border-box;outline:none;}
      .cdex-input:focus{border-color:var(--dsw-alias-label-dimmed,#6a6a70);}
      .cdex-confirm-msg{color:var(--dsw-alias-label-primary,#d4d4d4);font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;}
      .cdex-btn-danger{background:var(--dsw-alias-state-error-primary,#f14c4c);color:#ffffff;border-color:transparent;}
      .cdex-btn-danger:hover{opacity:.9;}
      .cdex-modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px;}
      .cdex-ref{background:var(--dsw-alias-bg-layer-1,#2d2d2d);border:1px solid var(--dsw-alias-border-l1,#3e3e42);border-radius:6px;padding:8px;margin-bottom:8px;}
      .cdex-ref-head{display:flex;align-items:center;gap:6px;margin-bottom:6px;font-size:12px;}
      .cdex-ref-path{flex:1;color:var(--dsw-alias-label-secondary,#9d9d9d);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .cdex-ref-code{background:var(--dsw-alias-bg-base,#1e1e1e);border-radius:4px;padding:6px;font-family:Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-all;color:var(--dsw-alias-label-primary,#d4d4d4);max-height:140px;overflow:auto;}
      /* 已使用（随消息消耗）的引用记录：整体弱化 + 「已使用」徽章 */
      .cdex-ref-used{opacity:.62;}
      .cdex-ref-usedbadge{flex:none;font-size:10px;line-height:16px;padding:0 6px;border-radius:8px;background:var(--dsw-alias-bg-layer-3,#3a3a41);color:var(--dsw-alias-label-secondary,#9d9d9d);}
      .cdex-section{color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:11px;text-transform:uppercase;letter-spacing:.05em;margin:12px 0 6px;}
      .cdex-hint{color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:12px;margin-top:12px;line-height:1.6;}
      .cdex-toast{position:fixed;z-index:10003;top:36px;left:50%;transform:translateX(-50%);background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);padding:9px 16px;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.4);max-width:80vw;cursor:grab;user-select:none;touch-action:none;}
      .cdex-toast.placed{transform:none;cursor:grabbing;}
      .cdex-toast-grip{margin-right:8px;opacity:.55;font-size:12px;letter-spacing:-1px;}
      .cdex-toast-x{flex:none;border:none;background:transparent;color:inherit;cursor:pointer;font-size:12px;line-height:1;padding:2px 0 2px 10px;margin-left:10px;opacity:.7;}
      .cdex-toast-x:hover{opacity:1;}
      .cdex-resize{position:absolute;right:0;bottom:0;width:18px;height:18px;cursor:nwse-resize;z-index:10;}
      .cdex-resize::after{content:'';position:absolute;right:4px;bottom:4px;width:8px;height:8px;border-right:2px solid var(--dsw-alias-label-secondary,#7f849c);border-bottom:2px solid var(--dsw-alias-label-secondary,#7f849c);}
      .cdex-aiinput-wrap{position:relative;padding:10px 14px 16px;background:transparent;border-top:1px solid var(--dsw-alias-border-l1,#3e3e42);}
      .cdex-aiinput-card{background:var(--dsw-alias-bg-overlay,#252526);border:1px solid var(--dsw-alias-border-l1,#3e3e42);border-radius:14px;box-shadow:0 2px 12px rgba(0,0,0,.18);overflow:hidden;}
      .cdex-aiinput-tags{display:flex;flex-wrap:wrap;gap:6px;padding:10px 12px 0;}
      .cdex-aiinput-tag{display:inline-flex;align-items:center;gap:6px;background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);border-radius:12px;padding:3px 10px 3px 12px;font-size:12px;max-width:260px;min-width:0;}
      .cdex-aiinput-tag-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}
      .cdex-aiinput-tag-tr{background:#b45309;color:#fff;}
      .cdex-aiinput-tag-x{border:none;background:transparent;color:var(--cdex-accent-fg,#ffffff);cursor:pointer;font-size:13px;padding:0;line-height:1;opacity:.85;}
      .cdex-aiinput-tag-x:hover{opacity:1;}
      /* 已发消息里的引用标签着色：与宿主输入框 chip 同色（--dsw-alias-state-business-primary） */
      .cdex-sent-chip{color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:500;margin:0 2px;border-radius:var(--dsw-radius-sm,4px);}
      .cdex-aiinput{display:flex;gap:10px;align-items:flex-end;padding:10px 12px 12px;}
      .cdex-aiinput-ta{flex:1;background:transparent;color:var(--dsw-alias-label-primary,#d4d4d4);border:none;outline:none;resize:none;font-family:inherit;font-size:13px;line-height:1.55;min-height:40px;max-height:160px;padding:4px 2px;}
      .cdex-aiinput-ta::placeholder{color:var(--dsw-alias-label-secondary,#8a8a8a);}
      .cdex-aiinput-ta:disabled{opacity:.55;}
      .cdex-aiinput-send{flex:0 0 auto;height:36px;min-width:76px;border:none;background:var(--cdex-accent-bg,#0f1115);color:var(--cdex-accent-fg,#ffffff);border-radius:999px;padding:0 18px;cursor:pointer;font-size:13px;font-weight:600;transition:filter .15s ease, opacity .15s ease;}
      .cdex-aiinput-send.ghosted{opacity:.4;cursor:not-allowed;}
      .cdex-aiinput-warn{margin:10px 12px 0;padding:6px 10px;border-radius:8px;background:rgba(230,162,60,.12);border:1px solid rgba(230,162,60,.4);color:#e6a23c;font-size:12px;line-height:1.5;}
      .cdex-aiinput-send:hover:not(:disabled){filter:brightness(1.12);}
      .cdex-aiinput-send:disabled{opacity:.4;cursor:not-allowed;}
      .cdex-aiinput-foot{display:flex;align-items:center;gap:12px;padding:8px 14px 12px;color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:12px;border-top:1px solid transparent;}
      .cdex-fp-bar{display:flex;gap:6px;margin-bottom:10px;align-items:center;}
      .cdex-fp-input{flex:1;box-sizing:border-box;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);border:1px solid var(--dsw-alias-border-l1,#3e3e42);border-radius:6px;padding:8px 10px;font-family:inherit;font-size:13px;outline:none;}
      .cdex-fp-list{max-height:420px;overflow:auto;}
      .cdex-fp-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:4px;cursor:pointer;}
      .cdex-fp-item:hover{background:var(--dsw-alias-bg-layer-1,#2a2d2e);}
      .cdex-fp-name{color:var(--dsw-alias-label-primary,#d4d4d4);font-size:13px;}
      .cdex-fp-crumbs{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-bottom:8px;min-height:22px;}
      .cdex-fp-crumb{color:var(--dsw-alias-label-secondary,#8a8a8a);cursor:pointer;border:none;background:transparent;padding:0;font-size:12.5px;}
      .cdex-fp-crumb:hover{color:var(--dsw-alias-label-primary,#ffffff);}
      .cdex-fp-crumb-sep{color:var(--dsw-alias-label-secondary,#6f6f6f);font-size:12px;}
      .cdex-fp-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:10px;}
      .cdex-fp-hint{color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:12px;margin-right:auto;align-self:center;}
      /* 插件配置卡片：样式逐条对齐宿主 PluginCard.module.css / fields.module.css（dsh-context 同源） */
      .cdx-pc-card{list-style:none;border:1px solid var(--dsw-alias-border-l2,#3e3e42);border-radius:12px;background:var(--dsw-alias-bg-layer-3,#2d2d2d);transition:border-color .16s,background .16s;}
      .cdx-pc-card:hover{border-color:var(--dsw-alias-label-dimmed,#6a6a70);}
      .cdx-pc-card-open,.cdx-pc-card-open:hover{background:var(--dsw-alias-bg-layer-2,#37373d);border-color:var(--dsw-alias-label-dimmed,#6a6a70);}
      .cdx-pc-header{width:100%;appearance:none;border:0;background:none;font:inherit;color:inherit;text-align:left;cursor:pointer;display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:12px;}
      .cdx-pc-header:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c6ef5);outline-offset:-2px;}
      .cdx-pc-headtext{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;}
      .cdx-pc-name{font-size:15px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdx-pc-desc{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#9d9d9d);}
      .cdx-pc-badge{flex:none;border-radius:999px;padding:1px 8px;font-size:11px;line-height:17px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform,#3a3a41);color:var(--dsw-alias-label-secondary,#9d9d9d);}
      .cdx-pc-chevron{flex:none;color:var(--dsw-alias-label-tertiary,#888);transition:transform .16s;display:inline-flex;}
      .cdx-pc-chevron-open{transform:rotate(180deg);}
      .cdx-pc-body{border-top:1px solid var(--dsw-alias-border-l2,#3e3e42);margin:0 16px;padding-bottom:8px;}
      .cdx-pc-field{display:flex;flex-direction:column;gap:6px;padding:12px 0;}
      .cdx-pc-field + .cdx-pc-field{border-top:1px solid var(--dsw-alias-border-l2,#3e3e42);}
      .cdx-pc-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
      .cdx-pc-label{flex:1;min-width:0;font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdx-pc-note{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#9d9d9d);word-break:break-all;}
      .cdx-pc-ok{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-success,#4ec9b0));word-break:break-all;}
      .cdx-pc-err{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-error,#f48771);word-break:break-all;}
      .cdx-pc-new{font-size:13px;font-weight:600;color:var(--dsw-alias-brand-primary,#4c6ef5);}
      .cdx-pc-btn{appearance:none;border:1px solid transparent;border-radius:8px;padding:5px 14px;font:inherit;font-size:13px;line-height:1.5;cursor:pointer;}
      .cdx-pc-btn-outline{border-color:var(--dsw-alias-border-l2,#3e3e42);background:none;color:var(--dsw-alias-label-secondary,#9d9d9d);}
      .cdx-pc-btn-outline:hover:not(:disabled){color:var(--dsw-alias-label-primary,#d4d4d4);border-color:var(--dsw-alias-label-dimmed,#6a6a70);}
      .cdx-pc-btn-primary{background:var(--dsw-alias-label-primary,#d4d4d4);color:var(--dsw-alias-bg-layer-3,#2d2d2d);}
      .cdx-pc-btn:disabled{opacity:.4;cursor:default;}
      .cdx-pc-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c6ef5);outline-offset:1px;}
      .cdx-pc-input{flex:1;min-width:220px;box-sizing:border-box;height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,#3e3e42);border-radius:8px;background:var(--dsw-alias-bg-layer-3,#2d2d2d);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary,#d4d4d4);outline:none;}
      .cdx-pc-input:focus-visible{border-color:var(--dsw-alias-brand-primary,#4c6ef5);}
      .cdx-pc-input::placeholder{color:var(--dsw-alias-label-tertiary,#777);}
      .cdx-pc-log{margin:0;background:var(--dsw-alias-bg-layer-1,#252526);border:1px solid var(--dsw-alias-border-l1,#333);border-radius:8px;padding:10px 12px;font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#9d9d9d);max-height:160px;overflow:auto;white-space:pre-wrap;word-break:break-all;}
      /* —— 编辑器主题三模式：根节点局部重定义语义变量（仅编辑器生效，不影响 DSH 其他界面）—— */
      .cdex-theme-light{--dsw-alias-bg-base:#f8f8f8;--dsw-alias-bg-layer-1:#f0f0f0;--dsw-alias-bg-layer-2:#f5f5f5;--dsw-alias-bg-layer-3:#ffffff;--dsw-alias-bg-module-platform:#eff1f3;--dsw-alias-bg-overlay:#ffffff;--dsw-alias-border-l1:#e5e5e5;--dsw-alias-border-l2:#d6d6d6;--dsw-alias-brand-primary:#0e639c;--dsw-alias-interactive-bg-hover:#e9e9e9;--dsw-alias-label-primary:#1f2328;--dsw-alias-label-secondary:#59636e;--dsw-alias-label-tertiary:#8c959f;--dsw-alias-label-dimmed:#b6bec6;--dsw-alias-label-error:#cf222e;--dsw-alias-label-success:#1a7f37;--dsw-alias-state-error-primary:#cf222e;--dsw-alias-state-success-primary:#1a7f37;--dsw-alias-state-warn-primary:#9a6700;--dsw-specific-sidebar-fill:#f0f0f0;--cdex-accent-bg:#0f1115;--cdex-accent-fg:#ffffff;--cdex-tk-kw:#af00db;--cdex-tk-str:#a31515;--cdex-tk-com:#008000;--cdex-tk-num:#098658;--cdex-tk-fn:#795e26;--cdex-tk-punc:#555555;}
      .cdex-theme-dark{--dsw-alias-bg-base:#1e1e1e;--dsw-alias-bg-layer-1:#252526;--dsw-alias-bg-layer-2:#37373d;--dsw-alias-bg-layer-3:#2d2d2d;--dsw-alias-bg-module-platform:#3a3a41;--dsw-alias-bg-overlay:#252526;--dsw-alias-border-l1:#333333;--dsw-alias-border-l2:#3e3e42;--dsw-alias-brand-primary:#0e639c;--dsw-alias-interactive-bg-hover:#3a3a41;--dsw-alias-label-primary:#d4d4d4;--dsw-alias-label-secondary:#9d9d9d;--dsw-alias-label-tertiary:#8a8a8a;--dsw-alias-label-dimmed:#6a6a70;--dsw-alias-label-error:#f48771;--dsw-alias-label-success:#4ec9b0;--dsw-alias-state-error-primary:#f48771;--dsw-alias-state-success-primary:#4ec9b0;--dsw-alias-state-warn-primary:#ffe082;--dsw-specific-sidebar-fill:#252526;--cdex-accent-bg:#ffffff;--cdex-accent-fg:#0f1115;--cdex-tk-kw:#c586c0;--cdex-tk-str:#ce9178;--cdex-tk-com:#6a9955;--cdex-tk-num:#b5cea8;--cdex-tk-fn:#dcdcaa;--cdex-tk-punc:#808080;}
      /* 停靠面板顶栏（复用自原生视图预览） */
      .cdex-nativeview-top{display:flex;align-items:center;height:34px;flex:0 0 auto;background:var(--dsw-alias-bg-layer-2,#323233);padding:0 10px;gap:8px;user-select:none;border-bottom:1px solid var(--dsw-alias-border-l1,#333333);}
      /* 右侧停靠模式：固定占右缘，壳层帧被 margin-right 推挤 */
      .cdex-dock{position:fixed;top:0;right:0;bottom:0;z-index:9000;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#d4d4d4);font-family:-apple-system,'Segoe UI',system-ui,sans-serif;font-size:13px;overflow:hidden;box-sizing:border-box;border-left:1px solid var(--dsw-alias-border-l2,#3e3e42);}
      .cdex-dock .cdex-main{flex:1;min-height:0;}
      .cdex-dock-grip{position:absolute;left:0;top:0;bottom:0;width:7px;cursor:col-resize;z-index:10;}
      .cdex-dock-grip:hover{background:var(--dsw-alias-interactive-bg-hover,#3a3a41);}
      .cdex-dock-toggle{border:1px solid var(--dsw-alias-border-l2,#3e3e42);background:var(--dsw-alias-bg-layer-2,#37373d);color:var(--dsw-alias-label-secondary,#9d9d9d);border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;white-space:nowrap;font-family:inherit;}
      .cdex-dock-toggle:hover{color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdex-dock-toggle.active{color:var(--dsw-alias-label-primary,#d4d4d4);border-color:var(--dsw-alias-label-dimmed,#6a6a70);}
      /* dsh 模式（不挂调色板）时的反色按钮与 token 色：
         反色按钮直接用 DSH 的 brand-primary（浅色=黑 / 深色=白），文字色取 bg-base（自动反色）；
         token 色由 tokensClass() 读宿主 theme 服务 snapshot 后挂 .cdex-tokens-light/dark */
      .cdex-workbench,.cdex-modebar{--cdex-accent-bg:var(--dsw-alias-brand-primary,#0f1115);--cdex-accent-fg:var(--dsw-alias-bg-base,#ffffff);}
      .cdex-tokens-light{--cdex-tk-kw:#af00db;--cdex-tk-str:#a31515;--cdex-tk-com:#008000;--cdex-tk-num:#098658;--cdex-tk-fn:#795e26;--cdex-tk-punc:#555555;}
      .cdex-tokens-dark{--cdex-tk-kw:#c586c0;--cdex-tk-str:#ce9178;--cdex-tk-com:#6a9955;--cdex-tk-num:#b5cea8;--cdex-tk-fn:#dcdcaa;--cdex-tk-punc:#808080;}
      /* —— 引用 chip 升级：文件图标 + hover 全路径 + 点击跳转编辑器 —— */
      .cdex-aiinput-tag{cursor:pointer;transition:filter .12s ease;}
      .cdex-aiinput-tag:hover{filter:brightness(1.18);}
      .cdex-tag-ic{display:inline-flex;align-items:center;flex:0 0 auto;}
      .cdex-tag-ic svg{display:block;}
      /* —— 引用 / 备注视图行可点击跳转 —— */
      .cdex-ref-link{cursor:pointer;}
      .cdex-ref-link:hover{color:var(--dsw-alias-label-primary,#d4d4d4);}
      .cdex-ref-link .cdex-tag-ic{margin-right:2px;vertical-align:-1px;}
      /* —— 消息区引用卡（Trae 式：左竖线 + 图标 + 文件名行号行，点击跳回编辑器） —— */
      .cdex-refcard{margin-top:8px;border-left:2px solid var(--dsw-alias-button-info-fill,#4176e6);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08));border-radius:0 8px 8px 0;padding:6px 10px;display:flex;flex-direction:column;gap:2px;max-width:100%;box-sizing:border-box;}
      .cdex-refcard-head{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a);margin-bottom:2px;}
      .cdex-refcard-row{display:flex;align-items:center;gap:6px;font-size:12px;line-height:20px;cursor:pointer;border-radius:4px;padding:0 4px;min-width:0;}
      .cdex-refcard-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));}
      .cdex-refcard-ic{display:inline-flex;align-items:center;flex:0 0 auto;}
      .cdex-refcard-ic svg{display:block;}
      .cdex-refcard-num{flex:none;min-width:16px;height:16px;border-radius:8px;background:var(--dsw-alias-bg-layer-3,#3a3a3f);color:var(--dsw-alias-label-secondary,#a8a8ad);font-size:10px;line-height:16px;text-align:center;padding:0 4px;}
      .cdex-refcard-name{color:var(--dsw-alias-label-primary,#d4d4d4);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .cdex-refcard-lines{color:var(--dsw-alias-button-info-fill,#4176e6);font-family:Consolas,'Cascadia Code',Menlo,monospace;font-size:11.5px;flex:0 0 auto;}
      .cdex-refcard-kind{flex:0 0 auto;margin-left:auto;font-size:10px;line-height:16px;padding:0 6px;border-radius:8px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18));color:var(--dsw-alias-label-secondary,#9d9d9d);}
    `; document.head.appendChild(tag); return () => tag.remove(); })

    /* ============ §3 状态层 ============ */
    const store = {
      open: false,
      view: 'files',
      modePos: null,
      windowed: true,
      win: { x: 16, y: 16, w: Math.round(vw * 0.72), h: Math.round(vh * 0.72) },
      // 右侧停靠模式（feature/native-layout）：dockOpen 开关 + dockW 面板宽度（px）
      dockOpen: false,
      dockW: Math.max(380, Math.min(Math.round(vw * 0.46), vw - 480)),
      sidebarCollapsed: false,
      sidebarW: 264,
      rootPath: null,
      nodes: {},
      tabs: [],
      activePath: null,
      closeConfirm: null, // 关闭未保存确认框：{ paths 待关列表, dirty 脏文件列表, keepActive 批量关闭后应激活的标签 }
      buffers: {},
      savedContent: {},
      dirty: {},
      externalChanged: {},
      loadSeq: {},
      activeNotes: [],
      references: [],
      inputActions: null,
      inputDraft: '',
      inputPhase: 'plain',
      filePickerOpen: false,
      browsePath: null,
      browseEntries: [],
      ctxMenu: null,
      nameDialog: null,
      confirmBox: null,
      noteEditor: null,
      toast: null,
      toastKeep: false,
      toastPos: null,
      sessionId: null,     // 当前会话 id（由输入区提供）：文件树根按会话解析/记忆
      rootSessionId: null, // 当前根归属哪个会话（落后于 sessionId 时触发重新解析；手动根由宿主按会话记忆）
      sessionEditor: {},   // 会话 id -> { tabs, activePath, nodes, rootPath }：切换会话时快照/恢复编辑器标签与文件树展开状态（滚动位按文件路径记忆于 scrollPos）
      scrollPos: {},       // 文件路径 -> {top,left}：每个标签记住自己的滚动位置（切换后恢复）
      error: null,
    }
    const listeners = new Set()
    function emit() { listeners.forEach((fn) => fn()) }
    function useStore() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        const fn = () => setTick((t) => t + 1)
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }, [])
      return store
    }

    let toastSeq = 0
    function showToast(msg) {
      store.toast = { msg, seq: ++toastSeq }
      store.toastKeep = false
      emit()
      scheduleToastHide(2800)
    }
    // 提示自动消失；正在被拖拽（toastKeep）时顺延，松手后短暂展示再消失。
    // seq 世代戳：手动 ✕ 关闭后残留的定时器不会误关下一条新提示。
    // timer 是宿主服务（ctx.get('timer')），可能缺失——缺失时回退 setTimeout，
    // 否则 scheduleToastHide 静默不挂定时器，提示条永远不关（历史上「有时不自动关闭」的根因）。
    function scheduleToastHide(ms) {
      const seq = store.toast ? store.toast.seq : 0
      const fire = () => {
        if (!store.toast || store.toast.seq !== seq) return // 已被手动关闭或已换新提示
        if (store.toastKeep) { scheduleToastHide(600); return }
        store.toast = null
        emit()
      }
      if (timer && typeof timer.timeout === 'function') timer.timeout(fire, ms)
      else if (typeof setTimeout === 'function') setTimeout(fire, ms)
    }
    // 手动关闭（✕ 兜底）：连带清 toastKeep，避免卡在拖拽态让后续提示无限顺延
    function closeToastNow() {
      store.toast = null
      store.toastKeep = false
      emit()
    }
    // 提示条拖拽：按住移动自定义位置（默认顶部居中，拖过之后记住位置，防止挡内容）
    function onToastPointerDown(e) {
      e.preventDefault()
      const el = e.currentTarget
      const rect = el.getBoundingClientRect()
      const base = store.toastPos || { x: rect.left, y: rect.top }
      const px = e.clientX, py = e.clientY
      store.toastKeep = true
      try { el.setPointerCapture(e.pointerId) } catch (err) {}
      function move(ev) {
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
        store.toastPos = {
          x: Math.max(4, Math.min(base.x + (ev.clientX - px), vw - rect.width - 4)),
          y: Math.max(4, Math.min(base.y + (ev.clientY - py), vh - rect.height - 4)),
        }
        emit()
      }
      function up() {
        store.toastKeep = false
        el.removeEventListener('pointermove', move)
        el.removeEventListener('pointerup', up)
        el.removeEventListener('pointercancel', up)
      }
      el.addEventListener('pointermove', move)
      el.addEventListener('pointerup', up)
      el.addEventListener('pointercancel', up)
    }
    function Toast() {
      const st = useStore()
      if (!st.toast) return null
      const style = st.toastPos ? { left: st.toastPos.x, top: st.toastPos.y } : null
      return h('div', { className: 'cdex-toast' + (st.toastPos ? ' placed' : ''), style: style, title: '按住可拖动位置（不再挡内容）', onPointerDown: onToastPointerDown },
        h('span', { className: 'cdex-toast-grip' }, '⠿'),
        st.toast.msg,
        // 手动关闭兜底：自动消失偶发失效时用户可一键关掉；✕ 上阻断 pointerdown，不触发拖拽
        h('button', { className: 'cdex-toast-x', title: '关闭提示',
          onPointerDown: (e) => { e.stopPropagation() },
          onClick: (e) => { e.stopPropagation(); closeToastNow() } }, '✕'),
      )
    }

    /* ============ 编辑器主题四态：dsh(默认,跟随 DSH 宿主外观) / system(跟随 OS) / light / dark ============ */
    // 原理：dsh 模式不挂任何类，直接继承 DSH 的 --dsw-alias-* 变量（v1.1.7 前的原始行为）；
    // 其余模式在编辑器根节点挂 .cdex-theme-light / .cdex-theme-dark 类，类内局部重定义
    // 语义变量（CSS 自定义属性作用域），不影响 DSH 其他界面。
    // system 模式用 matchMedia 监听操作系统外观切换，实时换肤。
    let themeMode = 'dsh'
    let mqDispose = null
    function systemPrefersDark() {
      try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) } catch (e) { return true }
    }
    // DSH 自身外观：优先读宿主 theme 服务 getTheme() 快照的 active.colorScheme（契约路径，
    // 0.1.5 与 0.2.x 方法名一致；getSnapshot/snapshot 是误判名，保留探测仅为极端兜底）；
    // 服务缺失时回退 body[data-ds-dark-theme]（旧版宿主）
    function dshPrefersDark() {
      try {
        const snap = themeService && (typeof themeService.getTheme === 'function' ? themeService.getTheme()
          : typeof themeService.getSnapshot === 'function' ? themeService.getSnapshot() : themeService.snapshot)
        if (snap && snap.active && (snap.active.colorScheme === 'dark' || snap.active.colorScheme === 'light')) {
          return snap.active.colorScheme === 'dark'
        }
      } catch (e) {}
      try { return !!(document.body && document.body.hasAttribute && document.body.hasAttribute('data-ds-dark-theme')) } catch (e) { return true }
    }
    function themeClass() {
      if (themeMode === 'light') return 'cdex-theme-light'
      if (themeMode === 'dark') return 'cdex-theme-dark'
      if (themeMode === 'system') return systemPrefersDark() ? 'cdex-theme-dark' : 'cdex-theme-light'
      return '' // dsh：继承宿主变量
    }
    // 语法 token 色类：dsh 模式按宿主当前外观选（palette 类自带 token 定义，无需另挂）
    function tokensClass() {
      if (themeMode === 'dsh') return dshPrefersDark() ? 'cdex-tokens-dark' : 'cdex-tokens-light'
      return ''
    }
    function setThemeMode(v) {
      themeMode = (v === 'light' || v === 'dark' || v === 'system') ? v : 'dsh'
      try {
        if (mqDispose) { mqDispose(); mqDispose = null }
        if (themeMode === 'system' && window.matchMedia) {
          const mq = window.matchMedia('(prefers-color-scheme: dark)')
          const onChange = () => emit()
          if (typeof mq.addEventListener === 'function') {
            mq.addEventListener('change', onChange)
            mqDispose = () => mq.removeEventListener('change', onChange)
          } else if (typeof mq.addListener === 'function') {
            mq.addListener(onChange)
            mqDispose = () => mq.removeListener(onChange)
          }
        }
        // dsh 模式跟随宿主外观：theme/change 事件（§1 已监听）驱动重渲染，无需再观察 body 属性
      } catch (e) {}
      emit()
    }

    /* ============ 纯工具函数 ============ */
    function baseName(p) {
      const parts = String(p || '').split(/[\\/]/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : String(p || '')
    }
    function tagLabel(r) {
      // 短小原则：只显示 文件名:起-止 行号，让用户知道引了什么即可；完整路径放 hover title
      const name = baseName(r.path)
      if (r.lineStart && r.lineEnd) return name + ':' + r.lineStart + '-' + r.lineEnd
      return name
    }
    // —— 文件类型图标：按扩展名给色，chip / 引用视图 / 消息引用卡共用 ——
    const FILE_ICON_COLOR = {
      ts: '#4a9eff', tsx: '#4a9eff', js: '#e2c08d', jsx: '#e2c08d', mjs: '#e2c08d', cjs: '#e2c08d', json: '#d7ba7d',
      md: '#9da5b4', mdx: '#9da5b4', txt: '#9da5b4',
      css: '#b180d7', scss: '#b180d7', less: '#b180d7',
      html: '#e37933', htm: '#e37933', xml: '#e37933', vue: '#41b883', svelte: '#e37933',
      py: '#4ec9b0', rs: '#d19a66', go: '#4ec9b0', java: '#c78d5a', kt: '#c78d5a',
      c: '#8a919f', h: '#8a919f', cpp: '#8a919f', cc: '#8a919f', hpp: '#8a919f', cs: '#4a9eff',
      sh: '#89d185', ps1: '#4a9eff', bat: '#89d185', cmd: '#89d185',
      yml: '#c7a252', yaml: '#c7a252', toml: '#c7a252', ini: '#c7a252', conf: '#c7a252', env: '#c7a252',
      png: '#dd6eb4', jpg: '#dd6eb4', jpeg: '#dd6eb4', gif: '#dd6eb4', webp: '#dd6eb4', svg: '#dd6eb4', ico: '#dd6eb4',
      zip: '#c7a252', gz: '#c7a252', tgz: '#c7a252', lock: '#8a919f',
    }
    // —— 已知二进制扩展名：不做文本读取/渲染（防 4MB 乱码进高亮层把页面卡死），打开只给占位提示 ——
    const BINARY_EXT = new Set(['zip', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'rar', '7z', 'jar', 'war', 'apk', 'exe', 'dll', 'so', 'dylib', 'bin', 'dat', 'class', 'pyc', 'pyd', 'db', 'sqlite', 'sqlite3', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'icns', 'avif', 'pdf', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'mp4', 'webm', 'mov', 'avi', 'mkv', 'psd', 'ai', 'sketch'])
    function isBinaryName(name) {
      const dot = String(name || '').lastIndexOf('.')
      if (dot <= 0) return false
      return BINARY_EXT.has(String(name).slice(dot + 1).toLowerCase())
    }
    function fileIconSvg(path) {
      const name = baseName(path)
      const dot = name.lastIndexOf('.')
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
      const color = FILE_ICON_COLOR[ext] || '#8a919f'
      return '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">'
        + '<path d="M4 1.5h5L13 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z" stroke="' + color + '" stroke-width="1.2" stroke-linejoin="round"/>'
        + '<path d="M9 1.5V5.5H13" stroke="' + color + '" stroke-width="1.2" stroke-linejoin="round"/></svg>'
    }
    const GLOBE_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">'
      + '<circle cx="8" cy="8" r="6.2" stroke="#7cc4ff" stroke-width="1.2"/>'
      + '<path d="M1.8 8h12.4M8 1.8c2.4 1.9 2.4 10.5 0 12.4M8 1.8c-2.4 1.9-2.4 10.5 0 12.4" stroke="#7cc4ff" stroke-width="1.1"/></svg>'
    function parentPath(p) {
      const s = String(p).replace(/[\\/]+$/, '')
      const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
      if (idx <= 0) return null
      const parent = s.slice(0, idx)
      if (/^[a-zA-Z]:$/.test(parent)) return parent + '\\'
      return parent || null
    }
    function crumbsOf(p) {
      if (!p) return []
      const sep = String(p).includes('\\') ? '\\' : '/'
      const parts = String(p).split(/[\\/]/).filter(Boolean)
      const crumbs = []
      let acc = ''
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (i === 0 && /^[a-zA-Z]:$/.test(part)) {
          acc = part + sep
        } else {
          acc = acc + part + sep
        }
        crumbs.push({ name: part, path: acc })
      }
      return crumbs
    }
    function langOf(p) {
      const ext = String(p || '').split('.').pop().toLowerCase()
      const map = { js:'javascript', jsx:'jsx', ts:'typescript', tsx:'tsx', py:'python', rs:'rust', go:'go', java:'java', c:'c', cpp:'cpp', cc:'cpp', h:'c', hpp:'cpp', css:'css', scss:'scss', html:'html', htm:'html', json:'json', md:'markdown', yml:'yaml', yaml:'yaml', sh:'shell', bash:'shell', ps1:'powershell', txt:'text', xml:'xml', sql:'sql', toml:'toml', ini:'ini' }
      return map[ext] || 'text'
    }
    function copyText(text) {
      let done = false
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {})
          done = true
        }
      } catch (e) {}
      if (!done) {
        try {
          if (typeof document !== 'undefined') {
            const ta = document.createElement('textarea')
            ta.value = text
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.focus(); ta.select()
            try { document.execCommand('copy') } catch (e2) {}
            document.body.removeChild(ta)
          }
        } catch (e) {}
      }
    }
    // —— 内联轻量语法高亮（自写 tokenizer，返回 HTML 字符串） ——
    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    }
    function span(cls, text) { return '<span class="' + cls + '">' + text + '</span>' }
    function highlight(code, lang) {
      if (!code) return ''
      const L = String(lang || '').toLowerCase()
      // 行注释前缀（按语言）
      let lineComment = '//'
      if (L === 'python' || L === 'py') lineComment = '#'
      else if (L === 'shell' || L === 'bash' || L === 'sh') lineComment = '#'
      else if (L === 'html' || L === 'xml' || L === 'css' || L === 'scss') lineComment = null
      // 关键字（按语言簇）
      let keywords = /^(function|return|if|else|for|while|const|let|var|new|class|extends|import|export|from|async|await|try|catch|throw|switch|case|break|continue|typeof|instanceof|this|true|false|null|undefined|interface|type|enum|declare|readonly|default|in|of|yield|do|void|static|public|private|protected|using|as|is|super|delete|void)$/
      if (L === 'python' || L === 'py') keywords = /^(def|return|if|elif|else|for|while|import|from|as|class|try|except|finally|raise|with|lambda|pass|break|continue|and|or|not|in|is|True|False|None|global|nonlocal|yield|assert|del|async|await)$/
      if (L === 'json') keywords = /^(true|false|null)$/
      const out = []
      let i = 0
      const n = code.length
      while (i < n) {
        const ch = code[i]
        // 行注释
        if (lineComment && code.startsWith(lineComment, i)) {
          let j = code.indexOf('\n', i)
          if (j < 0) j = n
          out.push(span('cdx-tk-com', esc(code.slice(i, j))))
          i = j
          continue
        }
        // 块注释
        if (code.startsWith('/*', i)) {
          let j = code.indexOf('*/', i)
          j = j < 0 ? n : j + 2
          out.push(span('cdx-tk-com', esc(code.slice(i, j))))
          i = j
          continue
        }
        // 字符串（单引号 / 双引号 / 反引号）
        if ((ch === '"' || ch === '\'' || ch === '`')) {
          const quote = ch
          let j = i + 1
          while (j < n && code[j] !== quote) {
            if (code[j] === '\\') j++
            j++
          }
          if (j < n) j++
          out.push(span('cdx-tk-str', esc(code.slice(i, j))))
          i = j
          continue
        }
        // 数字
        if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && code[i + 1] >= '0' && code[i + 1] <= '9')) {
          let j = i
          while (j < n && /[0-9a-fA-FxXbBoO_eE.\-]/.test(code[j])) j++
          out.push(span('cdx-tk-num', esc(code.slice(i, j))))
          i = j
          continue
        }
        // HTML/XML 标签
        if ((L === 'html' || L === 'xml') && ch === '<') {
          if (code.startsWith('<!--', i)) {
            let j = code.indexOf('-->', i)
            j = j < 0 ? n : j + 3
            out.push(span('cdx-tk-com', esc(code.slice(i, j))))
            i = j
            continue
          }
          let j = i + 1
          const isClose = code[j] === '/'
          if (isClose) j++
          let tagName = ''
          while (j < n && /[a-zA-Z0-9-]/.test(code[j])) { tagName += code[j]; j++ }
          if (!tagName) { out.push(esc('<', ch + code.slice(i + 1, Math.min(i + 2, n)))); i++; continue }
          out.push('<span class="cdx-tk-punc">&lt;</span>' + (isClose ? '<span class="cdx-tk-punc">/</span>' : '') + span('cdx-tk-tag', tagName))
          // 遍历属性直到闭合
          while (j < n && code[j] !== '>' && !(code[j] === '/')) {
            if (/\s/.test(code[j])) { out.push(esc(code[j])); j++; continue }
            let ks = j
            while (j < n && code[j] !== '=' && !/\s/.test(code[j]) && code[j] !== '>' && code[j] !== '/') j++
            const key = code.slice(ks, j)
            if (key) out.push(span('cdx-tk-attr', key))
            // 跳过 = "值"
            if (code[j] === '=') {
              out.push(esc('='))
              j++
              if (code[j] === '"' || code[j] === '\'') {
                const q = code[j]; let e = j + 1
                while (e < n && code[e] !== q) { if (code[e] === '\\') e++; e++ }
                if (e < n) e++
                out.push(span('cdx-tk-str', esc(code.slice(j, e))))
                j = e
              } else {
                let e = j
                while (e < n && !/\s/.test(code[e]) && code[e] !== '>' && code[e] !== '/') e++
                out.push(span('cdx-tk-str', esc(code.slice(j, e))))
                j = e
              }
            }
          }
          if (code[j] === '/') { out.push(span('cdx-tk-punc', '/')); j++ }
          if (code[j] === '>') { out.push(span('cdx-tk-punc', '>')); j++ }
          i = j
          continue
        }
        // 标识符 / 关键字 / 函数
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
          let j = i
          while (j < n && /[\w$]/.test(code[j])) j++
          const word = code.slice(i, j)
          let cls = 'cdx-tk-plain'
          const kws = String(keywords)
          if (keywords.test(word)) cls = 'cdx-tk-kw'
          else {
            // 函数名：后跟 (
            let k = j
            while (k < n && /\s/.test(code[k])) k++
            if (code[k] === '(') cls = 'cdx-tk-fn'
          }
          out.push(span(cls, word))
          i = j
          continue
        }
        // 其他（含 CSS 属性）
        if (L === 'css' || L === 'scss') {
          if (ch === '#') {
            // # 后跟十六进制（#fff / #1e73be）整体按数字着色；修复：原实现漏掉 i 推进导致死循环
            let j = i + 1
            while (j < n && /[0-9a-fA-F]/.test(code[j])) j++
            out.push(span('cdx-tk-num', esc(code.slice(i, j))))
            i = j
          } else {
            out.push(esc(ch))
            i++
          }
        }
        // 标点 / 普通字符
        else {
          if ('(){}[]<>=!+-*/&|;:,.?$%^~'.indexOf(ch) >= 0) out.push(span('cdx-tk-punc', esc(ch)))
          else out.push(esc(ch))
          i++
        }
      }
      return out.join('')
    }

    /* ============ §3.5 highlight.js 接线（vendor 资产经宿主路由懒加载；未就绪/失败回退上方自研 tokenizer） ============ */
    // 主题表：与 tools/vendor-hljs.mjs 的 THEMES、宿主端 SYN_THEME_IDS 一一对应（展示名单点维护）
    const SYN_THEMES = [
      ['github', 'GitHub'], ['github-dark', 'GitHub Dark'], ['atom-one-dark', 'Atom One Dark'], ['atom-one-light', 'Atom One Light'],
      ['monokai', 'Monokai'], ['dracula', 'Dracula'], ['nord', 'Nord'], ['vs', 'VS 浅色'], ['vs2015', 'VS2015 深色'], ['tokyo-night-dark', 'Tokyo Night Dark'],
    ]
    const HLJS_VENDOR_BASE = '/dsh-code-ui/vendor/'
    const HLJS_BIG_CHARS = 512 * 1024 // 超大文件不做 hljs（防卡顿），继续用轻量 tokenizer
    const HLJS_SYNC_MAX = 32 * 1024 // 该阈值内同步走 hljs：单帧渲染，杜绝 tokenizer↔hljs 交换帧（交换帧会重写 innerHTML 丢滚动位 → 每敲一个字符文本抖动）
    // langOf 的输出大多是 hljs 语言 id/别名；少数需归一，其余交给 hljs.getLanguage 解析，失败回退 plaintext
    const HLJS_LANG_FIX = { text: 'plaintext', jsx: 'javascript', tsx: 'typescript', htm: 'xml' }
    function hljsLangOf(lang) {
      const hljs = window.hljs
      if (!hljs || typeof hljs.getLanguage !== 'function') return null
      const l = HLJS_LANG_FIX[lang] || lang
      try { if (hljs.getLanguage(l)) return l } catch (e) {}
      return 'plaintext'
    }
    // 懒加载单例：经典 <script>/<link> 注入（切勿在 ModuleLoader factory 内 eval——UMD 会检测到
    // 假 module/exports 走 CJS 分支，挂到 module.exports 而不是 window.hljs）。
    // Electron(file://)/断网/路由缺失 → 失败态，永久回退自研 tokenizer（保底可用）。
    let hljsState = 'idle' // idle | loading | ready | failed
    let hljsPromise = null
    let selfVersion = '' // get-self 回填，用作 vendor 资产的 cache-bust query
    function loadHljs() {
      if (hljsState === 'ready') return Promise.resolve(true)
      if (hljsState === 'failed') return Promise.resolve(false)
      if (hljsPromise) return hljsPromise
      hljsState = 'loading'
      hljsPromise = new Promise((resolve) => {
        const settle = (ok) => {
          if (hljsState === 'ready') { resolve(true); return }
          hljsState = ok ? 'ready' : 'failed'
          if (!ok) hljsPromise = null
          resolve(ok)
          emit() // 就绪后重渲染：已打开文件从 tokenizer 输出切到 hljs 输出
        }
        try {
          const v = encodeURIComponent(selfVersion)
          const q = v ? ('?v=' + v) : ''
          const link = document.createElement('link')
          link.rel = 'stylesheet'
          link.href = HLJS_VENDOR_BASE + 'hljs-themes.css' + q
          const script = document.createElement('script')
          script.src = HLJS_VENDOR_BASE + 'highlight.full.min.js' + q
          script.onload = () => { settle(!!(window.hljs && typeof window.hljs.highlight === 'function')) }
          script.onerror = () => { settle(false) }
          // 超时兜底：15s 仍未就绪按失败处理（script 若迟到加载成功，onload 仍会升级为 ready）
          setTimeout(() => { if (hljsState === 'loading') settle(false) }, 15000)
          document.head.appendChild(link)
          document.head.appendChild(script)
        } catch (e) { settle(false) }
      })
      return hljsPromise
    }
    // 语法配色偏好：auto(默认,随编辑器明暗 GitHub/GitHub Dark) 或 SYN_THEMES 之一
    let synThemePref = 'auto'
    function editorPrefersDark() {
      if (themeMode === 'dark') return true
      if (themeMode === 'light') return false
      if (themeMode === 'system') return systemPrefersDark()
      return dshPrefersDark()
    }
    function synThemeId() {
      if (synThemePref !== 'auto') return synThemePref
      return editorPrefersDark() ? 'github-dark' : 'github'
    }
    // hljs 结果缓存 + 防抖重高亮：内容未变直接复用；变了先用自研 tokenizer 顶上（同步、有色、
    // 新敲的字符永远立即可见），停顿 ~60ms 后异步换成 hljs 输出并重渲染。
    const hljsCache = new Map()   // path -> { content, html }（超 24 个逐出最旧，防内存无界）
    const hljsPending = new Map() // path -> 取消句柄
    function hljsDelay(fn, ms) {
      if (timer && typeof timer.timeout === 'function') return timer.timeout(fn, ms)
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    }
    function scheduleHljs(p, content, lang) {
      const prev = hljsPending.get(p)
      if (prev) { try { prev() } catch (e) {} }
      const cancel = hljsDelay(() => {
        hljsPending.delete(p)
        let html = ''
        try {
          html = window.hljs.highlight(content, { language: hljsLangOf(lang) || 'plaintext', ignoreIllegals: true }).value
        } catch (e) {
          html = highlight(content, lang) // 单文件异常（不应发生）：退回 tokenizer 输出
        }
        // 与 tokenizer 输出保持行数一致：末尾换行补齐（textarea 会渲染最后的空行）
        if (content.endsWith('\n') && !html.endsWith('\n')) html += '\n'
        if (hljsCache.size > 24) { const first = hljsCache.keys().next().value; if (first !== undefined) hljsCache.delete(first) }
        hljsCache.set(p, { content, html })
        if (store.tabs.some((t) => t.path === p)) emit()
      }, 60)
      hljsPending.set(p, cancel)
    }
    // 编辑区高亮统一入口：hljs 就绪且文件不大 → hljs（缓存命中直用，否则防抖调度）；
    // 否则自研 tokenizer 同步渲染（加载中/失败/超大文件的回退面）
    function renderHighlight(p, content) {
      const lang = langOf(p)
      if (hljsState === 'idle') loadHljs() // 首次真正需要高亮时才触发懒加载
      if (hljsState !== 'ready' || content.length > HLJS_BIG_CHARS) return highlight(content, lang)
      const cached = hljsCache.get(p)
      if (cached && cached.content === content) return cached.html
      // 小文件同步走 hljs：一次渲染直接出最终结果。原「tokenizer 顶上 + 60ms 后换 hljs」
      // 的交换帧会让高亮层每击键重写两次 innerHTML（浏览器重写时 scrollTop/scrollLeft 被
      // 重置为 0），表现为滚动过的文件每敲一个字符文本抖动一下。
      if (content.length <= HLJS_SYNC_MAX) {
        let html
        try {
          html = window.hljs.highlight(content, { language: hljsLangOf(lang) || 'plaintext', ignoreIllegals: true }).value
        } catch (e) {
          html = highlight(content, lang) // 单文件异常（不应发生）：退回 tokenizer 输出
        }
        // 与 tokenizer 输出保持行数一致：末尾换行补齐（textarea 会渲染最后的空行）
        if (content.endsWith('\n') && !html.endsWith('\n')) html += '\n'
        if (hljsCache.size > 24) { const first = hljsCache.keys().next().value; if (first !== undefined) hljsCache.delete(first) }
        hljsCache.set(p, { content, html })
        return html
      }
      scheduleHljs(p, content, lang)
      return highlight(content, lang) // 大文件：tokenizer 顶上（同步、即时），60ms 防抖后换 hljs
    }

    /* ============ §4 RPC 操作层（文件树 / 标签页 / 引用备注） ============ */
    // —— 文件浏览器 ——
    async function browseDir(path) {
      if (!path) return
      store.browsePath = path
      store.browseEntries = []
      store.error = null
      emit()
      const res = await callHost('list-dir', { path })
      if (res && res.error) { store.error = res.error; emit(); return }
      store.browseEntries = (res && res.entries) || []
      emit()
    }
    function openFilePicker() {
      store.filePickerOpen = true
      emit()
      const start = store.browsePath || store.rootPath || null
      if (start) { browseDir(start); return }
      callHost('get-root', store.sessionId ? { sessionId: store.sessionId } : {}).then((r) => {
        if (r && r.root) { browseDir(r.root) }
        else { store.error = '未定位到工作区根，请在输入框粘贴目录或文件路径后回车'; emit() }
      })
    }
    function pickFile(path) {
      store.filePickerOpen = false
      emit()
      openFile(path)
    }
    async function setWorkspaceRoot(path) {
      if (!path) return
      // sessionId 一并上送：手动根按会话记忆（宿主 sessionRoots），其它会话不受影响
      const res = await callHost('set-root', { path, sessionId: store.sessionId })
      if (res && res.error) { showToast('设置失败：' + res.error); return }
      store.rootSessionId = store.sessionId // 手动根归属当前会话
      await applyRoot((res && res.root) ? res.root : path)
      showToast('工作区根目录：' + store.rootPath)
    }
    // 换根：标签页/缓冲/脏标记按会话记忆（handleSessionSwitch 快照恢复，均以绝对路径为键、
    // 跨根安全）。树状态（目录展开/已加载子目录）同样按会话恢复——nodes 里已有该根节点时
    // 跳过重置（同根换会话、或恢复了目标会话的树快照），只在新根没有树状态时重建。
    // 注意不能用 toggleExpand 展开：它是切换语义，会把已展开的根折叠回去。
    async function applyRoot(newRoot) {
      store.rootPath = newRoot
      if (!store.nodes[newRoot]) {
        store.nodes = {}
        store.browsePath = null
        store.browseEntries = []
        store.nodes[newRoot] = { name: baseName(newRoot), path: newRoot, isDir: true, children: [], expanded: true, loaded: false }
        store.filePickerOpen = false
        emit()
        await toggleExpand(newRoot)
        return
      }
      emit()
    }
    // —— 会话切换：编辑器状态按会话记忆 ——
    // 切换时快照当前会话的标签页/激活项/文件树（展开+已加载子目录）/根路径，恢复目标会话的；
    // 滚动位按文件路径记忆于 store.scrollPos（标签恢复挂载时自动回滚），焦点不恢复、由用户
    // 自己点击决定。缓冲/脏标记以绝对路径为键全局保留：切走再切回，未保存内容与 ● 状态
    // 原样还在，因此不再需要「有脏文件暂不跟随」守卫——根始终跟随新会话。
    function handleSessionSwitch(nextSid) {
      if (!nextSid || nextSid === store.sessionId) return
      const prevSid = store.sessionId
      const keyOf = (s) => s || '__no-session__'
      if (prevSid && store.rootPath) {
        store.sessionEditor[keyOf(prevSid)] = {
          tabs: store.tabs,
          activePath: store.activePath,
          nodes: store.nodes,
          rootPath: store.rootPath,
        }
      }
      const saved = store.sessionEditor[keyOf(nextSid)]
      store.tabs = saved ? saved.tabs : []
      store.activePath = saved ? saved.activePath : null
      store.nodes = saved && saved.nodes ? saved.nodes : {}
      store.rootPath = saved && saved.rootPath ? saved.rootPath : null
      store.activeNotes = []
      store.sessionId = nextSid
      store.references = []
      void loadReferences()
      emit()
      if (store.activePath) loadNotes(store.activePath)
      refresh()
    }
    // —— 文件树 ——
    async function refresh() {
      store.error = null
      const sid = store.sessionId
      // 首次无根、或会话已切换（rootSessionId 落后）都重新解析当前会话的根：
      // 自动=该会话 cwd；手动=宿主 sessionRoots 里该会话记忆的根
      if (!store.rootPath || (sid && sid !== store.rootSessionId)) {
        const r = await callHost('get-root', sid ? { sessionId: sid } : {})
        if (sid !== store.sessionId) return
        const root = (r && r.root) || null
        if (!root) {
          // 透出真实失败原因（transport failure / RPC 协议错误），不再只给笼统红字：
          // 通道整体 405（请求落 SPA 静态兜底）这类传输层问题一眼可辨，避免误判成根目录解析问题
          store.error = (r && r.error) ? ('获取根目录失败：' + r.error) : '未找到工作区根目录'
          emit(); return
        }
        await applyRoot(root)
        store.rootSessionId = sid
      } else {
        // 修复：刷新不再折叠整棵树，只重载根目录（子目录展开状态保留在 store.nodes）
        await reloadDir(store.rootPath)
      }
    }
    async function toggleExpand(path) {
      const node = store.nodes[path]
      if (!node) return
      if (node.expanded) { node.expanded = false; emit(); return }
      node.expanded = true
      if (!node.loaded) {
        node.loading = true; emit()
        const res = await callHost('list-dir', { path })
        node.loading = false; node.loaded = true
        if (res && res.error) { store.error = res.error; emit(); return }
        const entries = (res && res.entries) || []
        node.children = entries.map((e) => { store.nodes[e.path] = e; return e.path })
        emit()
      } else { emit() }
    }
    // —— 标签页 / 编辑 / 保存 ——
    // read-file 新契约（dsh ≥ 0.1.7-rc.1 二进制 Remote 结果）：res.bytes 为 Uint8Array，
    // 经 multipart 附件通道下发；0.1.5/0.1.6 老宿主无投影，bytes 走 JSON 落成下标对象，
    // 这里重建为 Uint8Array，同一份代码两端兼容。content 字段为更老服务端的兼容退路。
    // 返回 readOnly/reason：截断加载（>4MB 只取前 4MB）或二进制内容都禁写，防写坏磁盘文件。
    function decodeReadFileRes(res) {
      let bytes = res && res.bytes
      if (bytes && !(bytes instanceof Uint8Array)) {
        if (Array.isArray(bytes)) bytes = Uint8Array.from(bytes)
        else if (typeof bytes === 'object') {
          const keys = Object.keys(bytes)
          const u = new Uint8Array(keys.length)
          for (let k = 0; k < keys.length; k++) u[k] = Number(bytes[keys[k]]) & 255
          bytes = u
        } else bytes = null
      }
      let text
      let readOnly = false
      let reason = null
      if (bytes) {
        text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
        if (res.truncated) {
          readOnly = true
          reason = '文件超过 4MB，已只读加载前 4MB（保存已禁用）'
        } else if (text.indexOf('�') !== -1) {
          readOnly = true
          reason = '二进制文件，仅只读预览（保存已禁用）'
        }
      } else {
        text = res && typeof res.content === 'string' ? res.content : ''
      }
      return { text, readOnly, reason }
    }
    async function openFile(path) {
      const name = baseName(path)
      if (!store.tabs.some((t) => t.path === path)) {
        store.tabs.push({ path, name })
      }
      store.activePath = path
      store.error = null
      if (!(path in store.buffers)) {
        // 二进制文件（zip/图片/音视频/字体等）：不读盘不渲染，占位提示即可——
        // 4MB 乱码进 tokenizer/highlight 层是「选中 zip 页面卡死」的根因之一
        if (isBinaryName(name)) {
          const hint = '【二进制文件：' + name + '，不支持文本预览】'
          store.buffers[path] = hint
          store.savedContent[path] = hint
          store.dirty[path] = false
          store.readOnly = store.readOnly || {}
          store.readOnly[path] = true
          store.readOnlyReason = store.readOnlyReason || {}
          store.readOnlyReason[path] = '二进制文件，仅可备注/引用文件名'
          store.loadSeq[path] = (store.loadSeq[path] || 0) + 1
          store.externalChanged[path] = false
          emit()
          showToast('二进制文件（' + name + '），已跳过文本预览')
          loadNotes(path)
          return
        }
        store.buffers[path] = ''
        store.savedContent[path] = ''
        store.dirty[path] = false
        emit()
        const res = await callHost('read-file', { path })
        if (res && res.error) { store.error = res.error; emit(); return }
        const decoded = decodeReadFileRes(res)
        store.buffers[path] = decoded.text
        store.savedContent[path] = decoded.text
        store.readOnly = store.readOnly || {}
        store.readOnly[path] = decoded.readOnly
        store.readOnlyReason = store.readOnlyReason || {}
        store.readOnlyReason[path] = decoded.reason
        store.loadSeq[path] = (store.loadSeq[path] || 0) + 1
        store.externalChanged[path] = false
        emit()
        if (decoded.reason) showToast(decoded.reason)
        // 通知 host 建 fs.watch：外部修改进事件队列，编辑器 1 秒内自动同步
        callHost('watch-file', { path }).then(() => {})
      } else {
        emit()
      }
      loadNotes(path)
    }
    // —— 引用跳转：chip / 引用视图 / 消息引用卡共用。打开文件并选中行区间（选中即高亮），滚动到可视区 ——
    function editorLineOffset(content, line) {
      // line 为 1-based 行号；返回该行首字符在 buffer 中的偏移
      const lines = String(content).split('\n')
      let off = 0
      for (let i = 0; i < line - 1 && i < lines.length; i++) off += lines[i].length + 1
      return off
    }
    function waitForEditorBuffer(path, timeoutMs) {
      // openFile 异步读盘后 React 才提交 textarea 重挂载；rAF 轮询直到编辑区内容与缓冲一致
      const deadline = Date.now() + (timeoutMs || 2000)
      return new Promise((resolve) => {
        const tick = () => {
          const ta = editorTaEl
          const buf = store.buffers[path]
          if (ta && buf != null && ta.value === buf) { resolve(true); return }
          if (Date.now() > deadline) { resolve(false); return }
          if (typeof window !== 'undefined' && window.requestAnimationFrame) window.requestAnimationFrame(tick)
          else setTimeout(tick, 50)
        }
        tick()
      })
    }
    async function jumpToRef(r) {
      if (!r || !r.path) return
      await openFile(r.path)
      const content = store.buffers[r.path]
      if (!r.lineStart || typeof content !== 'string') return
      const ok = await waitForEditorBuffer(r.path)
      const ta = editorTaEl
      if (!ok || !ta) return
      try {
        const lines = content.split('\n')
        const start = editorLineOffset(content, r.lineStart)
        const endLine = Math.max(r.lineStart, r.lineEnd || r.lineStart)
        let end = start
        for (let i = r.lineStart - 1; i < Math.min(endLine, lines.length); i++) end += lines[i].length + 1
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(Math.min(start, ta.value.length), Math.min(end, ta.value.length))
        // 20px 行高与 .cdex-textarea/.cdex-code-ta 一致；目标行滚到视口上 1/3 处
        ta.scrollTop = Math.max(0, (r.lineStart - 1) * 20 - ta.clientHeight / 3)
        ta.dispatchEvent(new Event('scroll')) // 复用 onScroll：同步高亮层/行号槽并记忆滚动位
      } catch (e) {}
    }
    function closeTab(path) {
      const i = store.tabs.findIndex((t) => t.path === path)
      if (i < 0) return
      store.tabs.splice(i, 1)
      if (store.activePath === path) {
        const next = store.tabs[i] || store.tabs[i - 1] || null
        store.activePath = next ? next.path : null
        if (next) { loadNotes(next.path) } else { store.activeNotes = [] }
      }
      emit()
      // 标签关闭：释放 host 端 watcher
      callHost('unwatch-file', { path }).then(() => {})
    }
    // 统一关闭入口（标签 ✕、右键菜单各关闭项都走这里）：波及脏文件时弹确认框
    //（方案 A：保存并关闭 / 不保存 / 取消），干净的直接关。关闭已保存项除外——它只关干净的。
    function requestCloseTabs(paths, keepActive) {
      const list = (paths || []).filter((p) => store.tabs.some((t) => t.path === p))
      if (!list.length) return
      const dirtyList = list.filter((p) => store.dirty[p])
      if (!dirtyList.length) { closeTabsNow(list, keepActive); return }
      store.closeConfirm = { paths: list, dirty: dirtyList, keepActive: keepActive || null }
      emit()
    }
    // 立即关闭一批标签（不做脏检查）：顺序复用 closeTab 的邻居激活 + watcher 释放；
    // keepActive＝「关闭其他/关闭右侧」场景：结束后激活落到触发菜单的标签上
    function closeTabsNow(list, keepActive) {
      for (let i = 0; i < list.length; i++) closeTab(list[i])
      if (keepActive && store.tabs.some((t) => t.path === keepActive)) {
        store.activePath = keepActive
        loadNotes(keepActive)
      }
      emit()
    }
    // 确认框「保存并关闭」：逐个保存；保存失败（dirty 保持 true）的保留打开，其余关闭
    async function confirmSaveAndClose() {
      const cc = store.closeConfirm
      if (!cc) return
      store.closeConfirm = null
      emit()
      for (let i = 0; i < cc.dirty.length; i++) await saveFile(cc.dirty[i])
      closeTabsNow(cc.paths.filter((p) => !store.dirty[p]), cc.keepActive)
      const failed = cc.dirty.filter((p) => store.dirty[p])
      if (failed.length) showToast('有 ' + failed.length + ' 个文件保存失败，已保留打开')
    }
    // 外部修改同步：从磁盘重读单文件（脏缓冲不被自动覆盖，只有用户点 ⚡ 或确认后才走这里）
    async function reloadFromFile(path) {
      const res = await callHost('read-file', { path })
      if (res && res.error) { showToast('读取失败：' + res.error); return }
      const decoded = decodeReadFileRes(res)
      store.buffers[path] = decoded.text
      store.savedContent[path] = decoded.text
      store.dirty[path] = false
      store.externalChanged[path] = false
      store.readOnly = store.readOnly || {}
      store.readOnly[path] = decoded.readOnly
      store.readOnlyReason = store.readOnlyReason || {}
      store.readOnlyReason[path] = decoded.reason
      store.loadSeq[path] = (store.loadSeq[path] || 0) + 1
      emit()
      if (decoded.reason) showToast(decoded.reason)
    }
    // 每秒拉一次 host 的事件队列（fs.watch 真事件；无变化时返回空数组，开销极小）
    async function drainFileEvents() {
      if (store.tabs.length === 0) return
      const res = await callHost('take-file-events')
      if (!res || res.error) return
      const events = res.events || []
      for (let i = 0; i < events.length; i++) {
        const p = events[i] && events[i].path
        if (!p || !store.tabs.some((t) => t.path === p)) continue
        if (store.dirty[p]) {
          // 有未保存的本地修改：不覆盖，标记 ⚡ 等用户决定
          if (!store.externalChanged[p]) { store.externalChanged[p] = true; emit() }
        } else {
          await reloadFromFile(p)
          showToast('已同步外部修改：' + baseName(p))
        }
      }
    }
    async function saveFile(path) {
      const p = path || store.activePath
      if (!p) return
      if (store.readOnly && store.readOnly[p]) {
        showToast('只读：' + (store.readOnlyReason[p] || '该文件不可写'))
        return
      }
      const content = store.buffers[p]
      const res = await callHost('write-file', { path: p, content })
      if (res && res.error) { showToast('保存失败：' + res.error); return }
      store.savedContent[p] = content
      store.dirty[p] = false
      emit()
      showToast('已保存 ' + baseName(p))
    }
    // —— 引用 / 备注 读取 ——
    async function loadNotes(path) {
      const sid = store.sessionId
      const res = await callHost('list-notes', { path })
      if (sid !== store.sessionId) return
      if (res && res.notes) { store.activeNotes = res.notes; emit() }
    }
    async function loadReferences() {
      const sid = store.sessionId
      const res = await callHost('list-references')
      if (sid !== store.sessionId) return
      if (res && res.references) { store.references = res.references; emit() }
    }

    /* ============ §5 Actions 层（右键菜单 / 选区） ============ */
    function onEditorContext(e) {
      const ta = e.target
      const start = ta.selectionStart, end = ta.selectionEnd
      if (start === end) return
      e.preventDefault()
      const full = ta.value
      const text = full.slice(start, end)
      const lineStart = full.slice(0, start).split('\n').length
      const lineEnd = full.slice(0, end).split('\n').length
      const sel = { text, lineStart, lineEnd, path: store.activePath, language: langOf(store.activePath) }
      store.ctxMenu = { x: e.clientX, y: e.clientY, items: [
        { icon: '📋', label: '复制', act: () => { copyText(sel.text); showToast('已复制'); closeMenu() } },
        { icon: '📥', label: '粘贴到备注', act: () => { pasteToNote(sel); closeMenu() } },
        { icon: '📝', label: '添加备注', act: () => { openNoteEditor(sel); closeMenu() } },
        { icon: '🌐', label: '翻译', act: () => { doTranslate(sel); closeMenu() } },
        { icon: '🔗', label: '引用（给 AI）', act: () => { doCite(sel); closeMenu() } },
      ] }
      emit()
    }
    function closeMenu() { store.ctxMenu = null; emit() }
    // 标签页右键菜单：关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 关闭全部 + 复制路径。
    // 智能禁用：单项动作在无对象时置灰；「关闭已保存」只关干净标签、不触发确认框。
    function onTabContext(e, path) {
      const idx = store.tabs.findIndex((t) => t.path === path)
      if (idx < 0) return
      const savedPaths = store.tabs.filter((t) => !store.dirty[t.path]).map((t) => t.path)
      const rightPaths = store.tabs.slice(idx + 1).map((t) => t.path)
      store.ctxMenu = { x: e.clientX, y: e.clientY, items: [
        { icon: '', label: '关闭', act: () => requestCloseTabs([path]) },
        { icon: '', label: '关闭其他', disabled: store.tabs.length <= 1,
          act: () => requestCloseTabs(store.tabs.filter((t) => t.path !== path).map((t) => t.path), path) },
        { icon: '', label: '关闭右侧标签页', disabled: rightPaths.length === 0,
          act: () => requestCloseTabs(rightPaths, path) },
        { icon: '', label: '关闭已保存', disabled: savedPaths.length === 0,
          act: () => closeTabsNow(savedPaths) },
        { icon: '', label: '关闭全部', disabled: store.tabs.length === 0,
          act: () => requestCloseTabs(store.tabs.map((t) => t.path)) },
        { sep: true },
        { icon: '📋', label: '复制路径', act: () => { copyText(path); showToast('路径已复制') } },
      ] }
      emit()
    }
    async function doCite(sel) {
      const sid = store.inputSessionId
      const res = await callHost('add-reference', { path: sel.path, language: sel.language, lineStart: sel.lineStart, lineEnd: sel.lineEnd, text: sel.text, kind: 'cite' })
      if (res && res.reference) {
        if (sid !== store.inputSessionId) return showToast('会话已切换，未插入引用')
        // 允许重复引用：chip 在输入框句中可视化，重复用户看得见、可删，host 端不再去重
        if (!store.references.some((x) => x.id === res.reference.id)) store.references.push(res.reference)
        emit()
        // 路线A：优先把 chip 直接插进输入框末尾；失败（服务未就绪/草稿已变更等）仅提示
        let chipped = false
        try { chipped = insertRefChipDirect(res.reference) } catch (e) {}
        showToast(chipped ? '已插入输入框：' + chipLabelFor(res.reference) : '已引用：' + baseName(sel.path))
      }
    }
    async function doTranslate(sel) {
      const sid = store.inputSessionId
      const res = await callHost('add-reference', { path: sel.path, language: sel.language, lineStart: sel.lineStart, lineEnd: sel.lineEnd, text: sel.text, kind: 'translate' })
      if (sid !== store.inputSessionId) return
      if (res && res.reference) {
        if (!store.references.some((x) => x.id === res.reference.id)) store.references.push(res.reference)
        emit()
        // 与引用同款：优先把 🌐 chip 直接插进输入框末尾；失败退回提示（可在【引用/备注】查看）
        let chipped = false
        try { chipped = insertRefChipDirect(res.reference) } catch (e) {}
        showToast(chipped
          ? '已插入输入框：' + chipLabelFor(res.reference)
          : '已创建翻译引用（可在【引用/备注】查看）。对 AI 说「翻译我引用的内容」即可。')
      }
    }
    function openNoteEditor(sel) {
      store.noteEditor = { path: sel.path, lineStart: sel.lineStart, lineEnd: sel.lineEnd, note: '' }
      emit()
    }
    // —— 文件树右键：磁盘操作（真实文件系统，经 host RPC） ——
    function joinPath(dir, name) {
      const sep = String(dir).includes('\\') ? '\\' : '/'
      return String(dir).replace(/[\\/]+$/, '') + sep + name
    }
    // 重载单个目录节点（保持展开状态，不折叠整个树）
    async function reloadDir(path) {
      const n = store.nodes[path]
      if (!n || !n.isDir) return
      n.loaded = false
      n.children = []
      n.expanded = true
      n.loading = true; emit()
      const res = await callHost('list-dir', { path })
      n.loading = false; n.loaded = true
      if (res && res.error) { store.error = res.error; emit(); return }
      const entries = (res && res.entries) || []
      n.children = entries.map((e) => { store.nodes[e.path] = e; return e.path })
      emit()
    }
    // 整文件引用：只给 AI 绝对路径，AI 用自己的读取工具打开（允许重复引用，不去重）
    function citeWholeFile(path) {
      return doCite({ path, language: langOf(path), lineStart: null, lineEnd: null, text: '' })
    }
    // 文件树的根目录可独立切换。插入完整路径，避免目录被当成可读取的文件。
    function citeFolder(path, sid) {
      if (!sid || sid !== store.inputSessionId) return showToast('请在目标会话中重新右键选择文件夹')
      if (typeof path !== 'string' || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) || /[\x00-\x1f\x7f\u2028\u2029]/.test(path)) {
        return showToast('无法安全引用该路径，请使用复制路径')
      }
      const sep = !path.startsWith('/') && path.includes('\\') ? '\\' : '/'
      const dir = path.endsWith(sep) || path.endsWith('/') ? path : path + sep
      const ref = '@' + (/\s|"/.test(dir) ? JSON.stringify(dir) : dir)
      try {
        const shell = ctx.get('conversation').input.shell(sid)
        const snap = shell.snapshot
        const span = draftEnd(snap)
        if (!span) return showToast('请等输入框可编辑后重试')
        const prefix = snap.draft && !/\s$/.test(snap.draft) ? ' ' : ''
        if (shell.insertText(prefix + ref + ' ', span) !== true) {
          showToast('未插入路径，请检查当前草稿后重试')
        }
      } catch {
        showToast('无法确认插入结果，请检查输入框和 DSH 版本')
      }
    }
    // 重命名后同步标签页/缓冲/激活路径/watcher
    function renameTabSync(fromPath, toPath) {
      const affected = store.tabs.filter((t) => t.path === fromPath)
      affected.forEach((t) => { t.path = toPath; t.name = baseName(toPath) })
      if (toPath in store.buffers === false && fromPath in store.buffers) {
        store.buffers[toPath] = store.buffers[fromPath]
        store.savedContent[toPath] = store.savedContent[fromPath]
        store.dirty[toPath] = store.dirty[fromPath]
        store.externalChanged[toPath] = false
      }
      delete store.buffers[fromPath]; delete store.savedContent[fromPath]; delete store.dirty[fromPath]; delete store.externalChanged[fromPath]
      if (store.activePath === fromPath) store.activePath = toPath
      callHost('unwatch-file', { path: fromPath }).then(() => {})
      if (affected.length > 0) callHost('watch-file', { path: toPath }).then(() => {})
    }
    // 删除后清理：关掉该路径（及其目录下）所有打开的标签
    function closeTabsUnder(path) {
      const sep = String(path).includes('\\') ? '\\' : '/'
      const prefix = String(path).replace(/[\\/]+$/, '') + sep
      store.tabs.filter((t) => t.path === path || t.path.indexOf(prefix) === 0)
        .map((t) => t.path).forEach((p) => closeTab(p))
    }
    async function doRename(path, isDir) {
      const parent = parentPath(path)
      store.nameDialog = { mode: 'rename', path: path, dir: parent, isDir: !!isDir, curName: baseName(path) }
      emit()
    }
    async function doDelete(path, isDir) {
      store.confirmBox = {
        msg: isDir
          ? '确定删除文件夹「' + baseName(path) + '」吗？\n其中所有内容（含子目录）都会被永久删除。'
          : '确定删除文件「' + baseName(path) + '」吗？',
        danger: true,
        onOk: async () => {
          const res = await callHost('fs-delete', { path: path, recursive: !!isDir })
          if (res && res.error) { showToast('删除失败：' + res.error); return }
          closeTabsUnder(path)
          const parent = parentPath(path)
          if (parent && store.nodes[parent]) await reloadDir(parent)
          else await refresh()
          showToast('已删除：' + baseName(path))
        },
      }
      emit()
    }
    // 文件树节点右键菜单
    function openNodeMenu(e, node) {
      e.preventDefault(); e.stopPropagation()
      const items = []
      if (node.isDir) {
        const sid = store.inputSessionId
        items.push({ icon: '📁', label: '引用给 AI（文件夹）', act: () => citeFolder(node.path, sid) })
        items.push({ icon: '📄', label: '新建文件', act: () => { store.nameDialog = { mode: 'newfile', dir: node.path }; emit() } })
        items.push({ icon: '🗂', label: '新建文件夹', act: () => { store.nameDialog = { mode: 'newdir', dir: node.path }; emit() } })
        items.push({ icon: '🏠', label: '以此文件夹为根', act: () => setWorkspaceRoot(node.path) })
        items.push({ icon: '⟳', label: '刷新', act: () => reloadDir(node.path) })
      } else {
        items.push({ icon: '📄', label: '打开', act: () => openFile(node.path) })
        items.push({ icon: '🔗', label: '引用给 AI（整个文件）', act: () => citeWholeFile(node.path) })
      }
      items.push({ icon: '📋', label: '复制路径', act: () => { copyText(node.path); showToast('已复制路径：' + node.path) } })
      items.push({ icon: '📂', label: '在资源管理器中显示', act: () => callHost('fs-reveal', { path: node.path }).then((r) => { if (r && r.error) showToast('失败：' + r.error) }) })
      items.push({ icon: '✏️', label: '重命名', act: () => doRename(node.path, node.isDir) })
      const isRoot = node.path === store.rootPath
      items.push({ icon: '🗑', label: isRoot ? '删除（工作区根）' : (node.isDir ? '删除文件夹…' : '删除'), act: () => {
        if (isRoot) { showToast('工作区根目录不能在树里删除；请先更换根目录'); return }
        doDelete(node.path, node.isDir)
      } })
      store.ctxMenu = { x: e.clientX, y: e.clientY, items: items }
      emit()
    }
    // 文件树空白区右键
    function openTreeBlankMenu(e) {
      e.preventDefault()
      if (!store.rootPath) return
      store.ctxMenu = { x: e.clientX, y: e.clientY, items: [
        { icon: '📄', label: '新建文件（根目录）', act: () => { store.nameDialog = { mode: 'newfile', dir: store.rootPath }; emit() } },
        { icon: '🗂', label: '新建文件夹（根目录）', act: () => { store.nameDialog = { mode: 'newdir', dir: store.rootPath }; emit() } },
        { icon: '⟳', label: '刷新', act: () => refresh() },
        { icon: '🗃', label: '更换工作区根', act: () => openFilePicker() },
      ] }
      emit()
    }
    async function pasteToNote(sel) {
      let clip = ''
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.readText) {
          clip = await navigator.clipboard.readText()
        }
      } catch (e) {}
      store.noteEditor = { path: sel.path, lineStart: sel.lineStart, lineEnd: sel.lineEnd, note: clip }
      emit()
      showToast(clip ? '已粘贴到备注框，点击「保存」完成。' : '无法读取剪贴板，请在备注框内按 Ctrl+V 粘贴。')
    }
    async function delReference(id) {
      await callHost('delete-reference', { id })
      store.references = store.references.filter((r) => r.id !== id)
      emit()
    }
    async function delNote(id) {
      await callHost('delete-note', { id })
      store.activeNotes = store.activeNotes.filter((n) => n.id !== id)
      emit()
    }
    // —— 引用自动附带（AI 上下文） ——
    // —— 引用一次性消耗：引用只能随一条消息使用，发送后标记 used（chip 即刻清空）；
    // 已使用记录保留在【引用/备注】供用户查找（需要重复引用就重新选中代码再引用，不做重复引用按钮）。
    // 标记 used 而非删除：AI 在消息发出后才调 get_referenced_snippets，删掉就读不到了。
    function pendingRefs() {
      return store.references.filter((r) => !r.used)
    }
    // 编号唯一出口：待用引用按创建序 1..N（删除后重排，发送后清零）。
    // tag 显示 / 消息指针 / 引用卡 全部用它，保证用户说的「引用N」三处同号。
    function numberedPendingRefs() {
      return pendingRefs().map((r, i) => ({ r: r, n: i + 1 }))
    }
    function consumePendingRefs() {
      const pend = pendingRefs()
      const ids = pend.map((r) => r.id)
      for (let i = 0; i < pend.length; i++) {
        // 冻结发送时刻的编号到记录上：AI 经 get_referenced_snippets 读到的编号 = 用户在 tag 上看到的编号
        pend[i].used = true
        pend[i].usedAt = new Date().toISOString()
        pend[i].seq = i + 1
      }
      emit()
      // 每次发送都通知宿主（含空列表=清除该会话的「最近消息引用批次」）：
      // 批次经宿主 systemPrompt 动态 section 进模型上下文——消息正文不再附加指针文本
      // （用户要求：对话区不展示引用指针，但 AI 要知道并调用 get_referenced_snippets 读取）。
      callHost('use-references', { ids: ids, sessionId: store.inputSessionId || '' }).then(() => {})
    }

    /* —— 消息区引用卡：解析消息里的结构化指针，在用户气泡内追加 Trae 式引用行 —— */
    function parseRefsFromMessage(text) {
      const out = []
      if (!text || text.indexOf('[code UI] 已标记') < 0) return out
      const reCode = /^- (?:(\d+): )?代码引用 (.+):(\d+)-(\d+)（(.+)）$/gm
      const reTr = /^- (?:(\d+): )?翻译引用 (.+):(\d+)-(\d+)（(.+)）$/gm
      const reTrFile = /^- (?:(\d+): )?翻译引用 ([^:\n]+)（(.+)）$/gm // 名字段禁冒号：避免吞掉上面带行号条目
      const reFile = /^- (?:(\d+): )?文件引用 ([^:\n]+)（整文件，绝对路径：(.+)）$/gm
      let m
      while ((m = reCode.exec(text)) !== null) out.push({ num: m[1] ? +m[1] : null, name: m[2], lineStart: +m[3], lineEnd: +m[4], path: m[5], kind: 'cite' })
      while ((m = reTr.exec(text)) !== null) out.push({ num: m[1] ? +m[1] : null, name: m[2], lineStart: +m[3], lineEnd: +m[4], path: m[5], kind: 'translate' })
      while ((m = reFile.exec(text)) !== null) out.push({ num: m[1] ? +m[1] : null, name: m[2], path: m[3], kind: 'cite' })
      while ((m = reTrFile.exec(text)) !== null) out.push({ num: m[1] ? +m[1] : null, name: m[2], path: m[3], kind: 'translate' })
      return out
    }
    function buildRefCardEl(refs) {
      if (!refs || refs.length === 0) return null
      const card = document.createElement('div')
      card.className = 'cdex-refcard'
      const head = document.createElement('div')
      head.className = 'cdex-refcard-head'
      head.textContent = '引用上下文 ' + refs.length + ' 项 · 点击行跳转编辑器'
      card.appendChild(head)
      for (const r of refs) {
        const row = document.createElement('div')
        row.className = 'cdex-refcard-row'
        row.title = r.path + (r.lineStart ? ' : 第 ' + r.lineStart + '-' + r.lineEnd + ' 行' : '')
        const ic = document.createElement('span')
        ic.className = 'cdex-refcard-ic'
        ic.innerHTML = r.kind === 'translate' ? GLOBE_SVG : fileIconSvg(r.path)
        row.appendChild(ic)
        if (r.num) {
          const nb = document.createElement('span')
          nb.className = 'cdex-refcard-num'
          nb.textContent = String(r.num)
          row.appendChild(nb)
        }
        const nm = document.createElement('span')
        nm.className = 'cdex-refcard-name'
        nm.textContent = r.name || baseName(r.path)
        row.appendChild(nm)
        if (r.lineStart) {
          const ln = document.createElement('span')
          ln.className = 'cdex-refcard-lines'
          ln.textContent = ':' + r.lineStart + '-' + r.lineEnd
          row.appendChild(ln)
        }
        const kind = document.createElement('span')
        kind.className = 'cdex-refcard-kind'
        kind.textContent = r.kind === 'translate' ? '翻译' : (r.lineStart ? '代码' : '整文件')
        row.appendChild(kind)
        row.addEventListener('click', () => { jumpToRef({ path: r.path, lineStart: r.lineStart, lineEnd: r.lineEnd }) })
        card.appendChild(row)
      }
      return card
    }
    // 用户气泡结构（与 dsh 宿主对话区一致）：row[data-time-hover-root] > stack > bubble；
    // 只做「追加」不做搬移/改写——不碰 React 管理的节点，宿主重渲染丢卡后由观察器补挂。
    function scanRefCards(root) {
      const rows = root.querySelectorAll('[data-time-hover-root]:not([data-turn-tail])')
      for (const row of rows) {
        const text = row.textContent
        if (!text || text.indexOf('[code UI] 已标记') < 0) continue
        const stack = row.firstElementChild
        const bubble = stack ? stack.lastElementChild : null
        const target = (bubble instanceof HTMLElement) ? bubble : row
        if (target.querySelector(':scope > .cdex-refcard')) continue
        const refs = parseRefsFromMessage(text)
        if (refs.length === 0) continue
        const card = buildRefCardEl(refs)
        if (card) target.appendChild(card)
      }
    }
    function observeRefCards() {
      if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) return () => {}
      let scheduled = false
      const scan = () => { scheduled = false; try { scanRefCards(document) } catch (e) {} }
      const schedule = () => {
        if (scheduled) return
        scheduled = true
        if (typeof window !== 'undefined' && window.requestAnimationFrame) window.requestAnimationFrame(scan)
        else setTimeout(scan, 60)
      }
      const mo = new MutationObserver(schedule)
      mo.observe(document.body, { childList: true, subtree: true })
      schedule()
      return () => {
        try { mo.disconnect() } catch (e) {}
        try { document.querySelectorAll('.cdex-refcard').forEach((el) => el.remove()) } catch (e) {}
      }
    }

    /* —— 已发消息引用标签着色：把气泡里 serialize 出去的 `N:文件:起-止` / `🌐N:文件` 文本
      包成蓝色 chip 样式（与输入框里的 chip 同色）。宿主 projectUserText 只装饰 @// 形态，
      不认识本插件的编号引用格式，故由本观察器做纯展示层 overlay：
      只split/wrap 文本节点，不改写 React 管理结构；React 原位更新文本时由自愈逻辑unwrap 后重扫。 —— */
    // 带行号：N:文件名:起-止（文件名段不含空白/冒号，Windows basename 本无冒号）
    // 整文件：N:文件名.扩展名（强制要求扩展名，避免误伤 "12:30" 这类时间文本）
    const SENT_CHIP_RE = /(🌐)?\d+:([^\s:：,，;；()（）「」]+?:\d+-\d+|[^\s:：,，;；()（）「」]+?\.[A-Za-z0-9]{1,8})(?![\w.:-])/gu
    // 元素级剪枝：命中即整棵子树跳过（TreeWalker 对元素 FILTER_REJECT 不进入其子节点），
    // 编辑器大文件（数万文本节点）因此不会被反复全量遍历——这是 zip 卡死修复的关键之一
    const SENT_CHIP_PRUNE_SEL = 'textarea,input,script,style,pre,code,a,[contenteditable="true"],[data-ref-chip],.cdex-aiinput-tags,.cdex-refcard,.cdex-workbench,.cdex-dock,.cdex-sent-chip'
    function wrapSentChipsInTextNode(node) {
      const text = node.nodeValue
      if (!text || text.indexOf(':') < 0) return
      SENT_CHIP_RE.lastIndex = 0
      if (!SENT_CHIP_RE.test(text)) return
      SENT_CHIP_RE.lastIndex = 0
      const parent = node.parentNode
      if (!parent) return
      const frag = document.createDocumentFragment()
      let cursor = 0
      let m
      while ((m = SENT_CHIP_RE.exec(text)) !== null) {
        // 匹配点若黏在更长单词里（前一个是字母/数字/./:/-）跳过本次
        const prev = m.index > 0 ? text.charAt(m.index - 1) : ''
        if (/[\w.:-]/.test(prev)) continue
        if (m.index > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, m.index)))
        const chip = document.createElement('span')
        chip.className = 'cdex-sent-chip'
        chip.setAttribute('data-cdex-sent', '1')
        chip.title = m[0]
        chip.textContent = m[0]
        frag.appendChild(chip)
        cursor = m.index + m[0].length
      }
      if (cursor === 0) return // 全部因黏词跳过
      if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)))
      parent.replaceChild(frag, node)
    }
    function scanSentChips(root) {
      // 自愈：React 原位改写文本后，chip 内容可能残缺，unwrap 让文本回归自然后再重扫
      try {
        root.querySelectorAll('.cdex-sent-chip').forEach((chip) => {
          const t = chip.textContent || ''
          SENT_CHIP_RE.lastIndex = 0
          const m = SENT_CHIP_RE.exec(t)
          if (!m || m.index !== 0 || m[0].length !== t.length) {
            const p = chip.parentNode
            if (!p) return
            while (chip.firstChild) p.insertBefore(chip.firstChild, chip)
            p.removeChild(chip)
          }
        })
      } catch (e) {}
      if (typeof document.createTreeWalker !== 'function') return
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (node.nodeType === 1) {
            // 元素：剪枝（REJECT=连同子树跳过）或下探（SKIP=自身不收、继续子节点）
            return (typeof node.matches === 'function' && node.matches(SENT_CHIP_PRUNE_SEL))
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP
          }
          const v = node.nodeValue
          if (!v || v.indexOf(':') < 0) return NodeFilter.FILTER_REJECT
          SENT_CHIP_RE.lastIndex = 0
          return SENT_CHIP_RE.test(v) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
        },
      })
      const targets = []
      let n
      while ((n = walker.nextNode()) !== null) targets.push(n)
      for (const t of targets) { try { wrapSentChipsInTextNode(t) } catch (e) {} }
    }
    function observeSentChips() {
      if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) return () => {}
      let scheduled = false
      let cooldownUntil = 0 // 扫描超时后的冷却期：大 DOM 场景让出主线程，防持续冻结
      let cooldownTimer = null
      const scan = () => {
        scheduled = false
        const t0 = Date.now()
        try { scanSentChips(document.body) } catch (e) {}
        if (Date.now() - t0 > 80) cooldownUntil = Date.now() + 1500
      }
      const schedule = () => {
        if (scheduled) return
        scheduled = true
        const delay = cooldownUntil - Date.now()
        if (delay > 0) {
          if (!cooldownTimer) cooldownTimer = setTimeout(() => { cooldownTimer = null; kick() }, delay)
          return
        }
        kick()
      }
      const kick = () => {
        if (typeof window !== 'undefined' && window.requestAnimationFrame) window.requestAnimationFrame(scan)
        else setTimeout(scan, 60)
      }
      const mo = new MutationObserver(schedule)
      mo.observe(document.body, { childList: true, subtree: true, characterData: true })
      schedule()
      return () => {
        try { mo.disconnect() } catch (e) {}
        if (cooldownTimer) { clearTimeout(cooldownTimer); cooldownTimer = null }
        // unwrap 还原文本，不留痕迹
        try {
          document.querySelectorAll('.cdex-sent-chip').forEach((chip) => {
            const p = chip.parentNode
            if (!p) return
            while (chip.firstChild) p.insertBefore(chip.firstChild, chip)
            p.removeChild(chip)
          })
        } catch (e) {}
      }
    }

    /* ============ §6 Pointer 处理层（窗口拖拽 / 缩放 / 模式条移动） ============ */
    function onBarPointerDown(e) {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
      e.preventDefault()
      const bar = e.currentTarget
      const rect = bar.getBoundingClientRect()
      const startX = e.clientX, startY = e.clientY
      const baseX = store.modePos ? store.modePos.x : rect.left
      const baseY = store.modePos ? store.modePos.y : rect.top
      try { bar.setPointerCapture(e.pointerId) } catch (err) {}
      function move(ev) {
        store.modePos = { x: Math.max(0, baseX + (ev.clientX - startX)), y: Math.max(0, baseY + (ev.clientY - startY)) }
        emit()
      }
      function up() {
        bar.removeEventListener('pointermove', move)
        bar.removeEventListener('pointerup', up)
        bar.removeEventListener('pointercancel', up)
      }
      bar.addEventListener('pointermove', move)
      bar.addEventListener('pointerup', up)
      bar.addEventListener('pointercancel', up)
    }
    function onTopPointerDown(e) {
      if (!store.windowed) return
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
      e.preventDefault()
      const top = e.currentTarget
      const sx = store.win.x, sy = store.win.y
      const px = e.clientX, py = e.clientY
      try { top.setPointerCapture(e.pointerId) } catch (err) {}
      function move(ev) {
        store.win.x = Math.max(0, sx + (ev.clientX - px))
        store.win.y = Math.max(0, sy + (ev.clientY - py))
        emit()
      }
      function up() {
        top.removeEventListener('pointermove', move)
        top.removeEventListener('pointerup', up)
        top.removeEventListener('pointercancel', up)
      }
      top.addEventListener('pointermove', move)
      top.addEventListener('pointerup', up)
      top.addEventListener('pointercancel', up)
    }
    function onResizePointerDown(e) {
      if (!store.windowed) return
      e.preventDefault()
      const handle = e.currentTarget
      const sw = store.win.w, sh = store.win.h
      const px = e.clientX, py = e.clientY
      try { handle.setPointerCapture(e.pointerId) } catch (err) {}
      function move(ev) {
        store.win.w = Math.max(360, sw + (ev.clientX - px))
        store.win.h = Math.max(260, sh + (ev.clientY - py))
        emit()
      }
      function up() {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    }

    /* ============ §7 组件层（V.* 命名空间） ============ */
    let selfSending = false // AiInput 副本自己发送时置位，让挂钩的 submit 不重复附加指针
    // shell.submit 补丁：宿主输入条的回车/发送按钮走 keyboard.submit = shell.submit（SessionInputShell），
    // 不经过 inputActions.submit（那条只有发送按钮内部转发和插件输入卡用）——补丁必须挂在 shell.submit
    // 这个必经点，否则原生输入条发送时引用既不附带指针也不消耗。
    const patchedShells = new WeakSet()
    function ensureShellSubmitPatch() {
      try {
        const sid = store.inputSessionId
        if (!sid) return
        const conversation = ctx.get('conversation')
        const hub = conversation && conversation.input
        if (!hub || typeof hub.shell !== 'function') return
        const shell = hub.shell(sid)
        if (!shell || typeof shell.submit !== 'function' || typeof shell.setDraft !== 'function') return
        if (patchedShells.has(shell)) return
        patchedShells.add(shell)
        const origSubmit = shell.submit
        shell.submit = function () {
          // 引用不再附加到消息正文：消耗只做两件事——本地标记 used + 通知宿主更新
          // 「最近消息引用批次」（宿主经 systemPrompt section 透给模型，对话区不展示）。
          try { if (!selfSending) consumePendingRefs() } catch (e) {}
          return origSubmit.apply(shell, arguments)
        }
      } catch (e) {}
    }
    // （历史：曾在 conversation.input.dock 插槽挂"输入条上方引用 tag 条"（P1-15），
    //   行内 chip（路线A）落地后冗余，已移除——引用的直接可视化由输入框内 chip 承担。）
    function InputBridge(props) {
      const useInput = props.useInput
      const inputState = typeof useInput === 'function' ? useInput((s) => s) : undefined
      const inputActions = props.inputActions
      React.useEffect(() => {
        store.inputActions = inputActions || null
        if (inputState) {
          store.inputDraft = inputState.draft
          store.inputPhase = inputState.phase
          // 路线A直接插 chip 所需：compose() 快照的 draftRev（插入 CAS）+ 草稿中 code-ui chip 携带的引用 id
          if (typeof inputState.draftRev === 'number') store.inputDraftRev = inputState.draftRev
          try {
            const ids = new Set()
            const occs = Array.isArray(inputState.occurrences) ? inputState.occurrences : []
            for (const o of occs) {
              if (!o || o.source !== 'code-ui') continue
              const cr = parseChipRef(o.ref)
              if (cr && cr.id) ids.add(cr.id)
            }
            store.draftChipIds = ids
          } catch (e) {}
        }
        if (props.sessionId) { handleSessionSwitch(props.sessionId); store.inputSessionId = props.sessionId }
        ensureShellSubmitPatch() // 每次渲染尝试挂 shell.submit 补丁（WeakSet 幂等，会话切换后补新 shell）
        emit()
      })
      // 挂钩 DSH 原生输入条的发送：存在引用时把指针附进草稿再发（整文件=绝对路径）。
      // actions 对象「每会话一个稳定身份」，补丁安全；卸载/换会话时还原原方法。
      React.useEffect(() => {
        if (!inputActions || typeof inputActions.submit !== 'function') return
        if (inputActions.__cdexPatched) return
        const orig = inputActions.submit
        inputActions.__cdexPatched = true
        inputActions.submit = function () {
          // 引用不进消息正文（指针经宿主 systemPrompt section 只给模型）；这里只消耗。
          try { if (!selfSending) consumePendingRefs() } catch (e) {}
          return orig.apply(inputActions, arguments)
        }
        return () => {
          try { inputActions.submit = orig; delete inputActions.__cdexPatched } catch (e) {}
        }
      }, [inputActions])
      return null
    }
    function AiInput() {
      const st = useStore()
      let taEl = null
      const disabled = !st.inputActions
      // 引用与翻译请求都只显示「标签」：内容不进输入框/消息正文，AI 经 get_referenced_snippets 工具读取。
      // 只显示未使用引用：used 的已随旧消息消耗（chip 清空），记录在【引用/备注】的已使用区。
      const refs = st.references.filter((r) => !r.used)
      const citeCount = refs.filter((r) => r.kind === 'cite').length
      const trCount = refs.length - citeCount
      const submit = () => {
        if (!st.inputActions || !taEl) {
          // 无会话时明确告知原因，而不是无声无息
          if (!st.inputActions) showToast('请先打开一个会话再发送：在主界面新建或选择会话后，这里即可发送')
          return
        }
        const text = taEl.value
        if (!text.trim() && refs.length === 0) return
        // 引用不进消息正文（指针经宿主 systemPrompt section 只给模型），原文直发
        selfSending = true
        try {
          st.inputActions.setDraft(text)
          st.inputActions.submit()
        } finally { selfSending = false }
        // 引用随本条消息消耗（chip 清空；记录留在【引用/备注】已使用区）
        consumePendingRefs()
        taEl.value = ''
      }
      return h('div', { className: 'cdex-aiinput-wrap' },
        h('div', { className: 'cdex-aiinput-card' },
          disabled ? h('div', { className: 'cdex-aiinput-warn' }, '⚠ 未打开会话：请先在主界面新建或选择一个会话，之后即可在此发送（引用标签会保留）') : null,
          refs.length > 0 ? h('div', { className: 'cdex-aiinput-tags' },
            refs.map((r, i) => h('span', { className: 'cdex-aiinput-tag' + (r.kind === 'translate' ? ' cdex-aiinput-tag-tr' : ''), key: r.id,
              title: '#' + (i + 1) + ' ' + r.path + (r.lineStart ? ' : 第 ' + r.lineStart + '-' + r.lineEnd + ' 行' : '') + '（点击跳转编辑器，✕ 删除；对 AI 说「引用' + (i + 1) + '」即指此条）',
              onClick: () => jumpToRef(r) },
              h('span', { className: 'cdex-tag-ic', dangerouslySetInnerHTML: { __html: r.kind === 'translate' ? GLOBE_SVG : fileIconSvg(r.path) } }),
              h('span', { className: 'cdex-aiinput-tag-label' }, (r.kind === 'translate' ? '🌐' : '') + (i + 1) + ':' + tagLabel(r)),
              h('button', { className: 'cdex-aiinput-tag-x', title: r.kind === 'translate' ? '删除翻译引用' : '删除引用', onClick: (e) => { e.stopPropagation(); delReference(r.id) } }, '✕'),
            )),
          ) : null,
          h('div', { className: 'cdex-aiinput' },
            h('textarea', {
              className: 'cdex-aiinput-ta',
              ref: (el) => { taEl = el },
              placeholder: disabled ? '请先打开一个会话（在主界面新建或选择会话后即可发送）' : '给 AI 发消息…（Ctrl+Enter 发送）',
              disabled: disabled,
              onKeyDown: (e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  submit()
                }
              },
            }),
            // 不用 HTML disabled（收不到点击）：置灰样式 + 点击弹原因，点了就有反馈
            h('button', {
              className: 'cdex-aiinput-send' + (disabled ? ' ghosted' : ''),
              'aria-disabled': disabled,
              title: disabled ? '请先打开一个会话' : '发送（Ctrl+Enter）',
              onClick: () => {
                if (disabled) { showToast('请先打开一个会话再发送：在主界面新建或选择会话后，这里即可发送'); return }
                submit()
              },
            }, '发送'),
          ),
          h('div', { className: 'cdex-aiinput-foot' },
            h('span', null, 'Ctrl+Enter 发送'),
            h('span', null, 'Shift+Enter 换行'),
            citeCount + trCount > 0 ? h('span', null, '已引用 ' + citeCount + ' 段代码 · ' + trCount + ' 条翻译（AI 经工具读取，不占消息正文）') : null,
          ),
        ),
      )
    }
    function FilePicker() {
      const st = useStore()
      if (!st.filePickerOpen) return null
      const dirs = st.browseEntries.filter((x) => x.isDir)
      const files = st.browseEntries.filter((x) => !x.isDir)
      const crumbs = crumbsOf(st.browsePath)
      const close = () => { st.filePickerOpen = false; emit() }
      const goUp = () => { if (st.browsePath) { const p = parentPath(st.browsePath); if (p) browseDir(p) } }
      const goTo = (e) => {
        if (e.key === 'Enter') {
          const raw = e.target.value
          const p = raw && raw.trim()
          if (!p) return
          callHost('stat-path', { path: p }).then((res) => {
            if (!res || res.error) { showToast('无法访问该路径：' + ((res && res.error) || '未知错误')); return }
            // 手动输入 + 回车 = 直接认定：目录设为工作区根，文件直接打开
            if (res.isDir) { setWorkspaceRoot(res.path || p) }
            else if (res.isFile) { pickFile(res.path || p) }
            // 兼容回退：宿主 isDir 字段缺失但路径确实存在时，按目录尝试浏览（list-dir 对非目录会给出真实错误）
            else if (res.exists) { browseDir(p) }
            else { showToast('路径不存在或不可用：' + p) }
          })
        }
      }
      // 当前浏览到的文件夹；未浏览时回退到已识别的工作区根，保证按钮不无谓置灰
      const curDir = st.browsePath || st.rootPath
      const confirm = () => { if (curDir) setWorkspaceRoot(curDir) }
      return h('div', { className: 'cdex-modal', onClick: close },
        h('div', { className: 'cdex-modal-box', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'cdex-modal-title' }, '打开文件'),
          h('div', { className: 'cdex-fp-crumbs' },
            crumbs.map((c, i) => h('span', { key: i },
              h('button', { className: 'cdex-fp-crumb', onClick: () => browseDir(c.path) }, c.name),
              i < crumbs.length - 1 ? h('span', { className: 'cdex-fp-crumb-sep' }, '›') : null,
            )),
          ),
          h('div', { className: 'cdex-fp-bar' },
            h('button', { className: 'cdex-btn-ghost', onClick: goUp, title: '上级目录' }, '↑'),
            h('input', { className: 'cdex-fp-input', defaultValue: curDir || '', placeholder: '输入路径后回车：文件夹=设为根，文件=打开', onKeyDown: goTo }),
          ),
          h('div', { className: 'cdex-fp-list' },
            dirs.map((d) => h('div', { className: 'cdex-fp-item', key: d.path, onClick: () => browseDir(d.path) },
              h('span', { className: 'cdex-fp-name' }, '📁 ' + d.name),
            )),
            files.map((f) => h('div', { className: 'cdex-fp-item', key: f.path, onClick: () => pickFile(f.path) },
              h('span', { className: 'cdex-fp-name' }, '📄 ' + f.name),
            )),
            dirs.length === 0 && files.length === 0 ? h('div', { className: 'cdex-empty' }, st.error ? String(st.error) : '空目录') : null,
          ),
          h('div', { className: 'cdex-fp-actions' },
            h('span', { className: 'cdex-fp-hint' }, '输入路径回车即认定：文件夹设为根、文件直接打开；点条目仅浏览，此时用右下按钮确认'),
            h('button', { className: 'cdex-btn-ghost', onClick: close }, '取消'),
            h('button', { className: 'cdex-btn', onClick: confirm, disabled: !curDir }, '以此文件夹为根'),
          ),
        ),
      )
    }
    function ModeTabs() {
      const st = useStore()
      const style = st.modePos ? { top: st.modePos.y, left: st.modePos.x } : { top: 10, left: '50%', transform: 'translateX(-50%)' }
      return h('div', { className: 'cdex-modebar ' + themeClass() + ' ' + tokensClass(), style: style, onPointerDown: onBarPointerDown },
        h('span', { className: 'cdex-mode-grip', title: '拖拽移动' }, '⠿'),
        h('button', { className: 'cdex-mode-tab' + (st.open ? ' active' : ''), onClick: () => { if (!st.open) toggleUiMode('codeui') } }, 'code UI'),
        h('button', { className: 'cdex-mode-tab' + (!st.open ? ' active' : ''), onClick: () => { if (st.open) toggleUiMode('native') } }, 'dsh UI'),
      )
    }
    function ActivityBar() {
      const st = useStore()
      return h('div', { className: 'cdex-activitybar' },
        h('button', { className: 'cdex-abar-btn' + (st.view === 'files' ? ' active' : ''), title: st.sidebarCollapsed ? '展开资源管理器' : '资源管理器（再点一次收起）', onClick: () => { if (st.sidebarCollapsed) { st.sidebarCollapsed = false; st.view = 'files' } else if (st.view === 'files') { st.sidebarCollapsed = true } else { st.view = 'files' } emit() } }, '📁'),
        h('button', { className: 'cdex-abar-btn' + (st.view === 'refs' ? ' active' : ''), title: '引用 / 备注', onClick: () => { st.view = 'refs'; emit() } }, '📎'),
        h('div', { className: 'cdex-abar-spacer' }),
        h('button', { className: 'cdex-abar-btn', title: '帮助', onClick: () => showToast('选中代码右键可：复制 / 粘贴 / 备注 / 翻译 / 引用给 AI。Ctrl+S 保存。Ctrl+P 打开文件。') }, 'ⓘ'),
        h('button', { className: 'cdex-abar-btn', title: '退出编辑器（切回dsh UI）', onClick: () => toggleUiMode('native') }, '↩'),
      )
    }
    function TreeNode(props) {
      const st = useStore()
      const node = st.nodes[props.path]
      if (!node) return null
      const style = { paddingLeft: (6 + props.depth * 14) + 'px' }
      const cls = 'cdex-node' + (st.activePath === node.path ? ' active' : '')
      const children = node.isDir && node.expanded ? (node.children || []).map((c) => h(TreeNode, { key: c, path: c, depth: props.depth + 1 })) : null
      return h('div', null,
        h('div', { className: cls, style: style, onClick: () => { node.isDir ? toggleExpand(node.path) : openFile(node.path) }, onContextMenu: (e) => openNodeMenu(e, node) },
          node.isDir ? h('span', { className: 'cdex-arrow' }, node.expanded ? '▾' : '▸') : h('span', { className: 'cdex-arrow' }, ''),
          h('span', { className: node.isDir ? 'cdex-folder' : 'cdex-file' }, node.isDir ? '📁 ' : '📄 ', node.name),
        ),
        children,
      )
    }
    function FileTree() {
      const st = useStore()
      return h('div', { className: 'cdex-sidebar', style: { width: st.sidebarW } },
        h('div', { className: 'cdex-sb-resize', title: '拖拽调整宽度（拖到最窄松手即收起）', onPointerDown: onSbResizeDown }),
        h('div', { className: 'cdex-sidebar-head' },
          h('span', { title: st.rootPath || '' }, st.rootPath ? ('资源管理器 · ' + baseName(st.rootPath)) : '资源管理器'),
          h('span', null,
            h('button', { className: 'cdex-btn-ghost', onClick: refresh, title: '刷新' }, '⟳'),
            h('button', { className: 'cdex-btn-ghost', onClick: () => { store.sidebarCollapsed = true; emit() }, title: '收起侧栏' }, '«'),
          ),
        ),
        h('div', { className: 'cdex-tree', onContextMenu: (e) => { if (!e.target.closest || !e.target.closest('.cdex-node')) openTreeBlankMenu(e) } },
          st.error ? h('div', { className: 'cdex-error' }, String(st.error)) : null,
          st.rootPath ? h(TreeNode, { path: st.rootPath, depth: 0 }) : h('div', { className: 'cdex-empty' }, '正在加载目录…'),
        ),
      )
    }
    function RefItem(r) {
      return h('div', { className: 'cdex-ref' + (r.used ? ' cdex-ref-used' : ''), key: r.id,
        title: '右键：复制 / 翻译 / 引用（给AI）', onContextMenu: (e) => onRefContext(e, r) },
        h('div', { className: 'cdex-ref-head' },
          h('span', { className: 'cdex-ref-path cdex-ref-link',
            title: r.path + (r.lineStart ? ' : 第 ' + r.lineStart + '-' + r.lineEnd + ' 行' : '') + '（点击跳转编辑器）',
            onClick: () => jumpToRef(r) },
            h('span', { className: 'cdex-tag-ic', dangerouslySetInnerHTML: { __html: r.kind === 'translate' ? GLOBE_SVG : fileIconSvg(r.path) } }),
            r.path, r.lineStart ? (' :' + r.lineStart + '-' + r.lineEnd) : (r.kind === 'cite' ? ' （整个文件）' : ''),
          ),
          r.used ? h('span', { className: 'cdex-ref-usedbadge', title: r.usedAt ? ('随消息消耗于 ' + r.usedAt) : '已随消息消耗' }, '已使用') : null,
          h('button', { className: 'cdex-btn-ghost', title: r.used ? '删除已使用记录' : '删除引用', onClick: () => delReference(r.id) }, '✕'),
        ),
        h('div', { className: 'cdex-ref-code' }, r.text ? r.text.slice(0, 500) : '（AI 将按绝对路径自行读取整个文件）'),
      )
    }
    /* —— 【引用/备注】条目右键菜单：复制 / 翻译 / 引用（给AI）——
       引用记录自带 path/行区间/正文，直接复用；备注只存批注不存代码，
       翻译/引用前先经 read-file 从磁盘取回对应行内容。 */
    function refMenuItems(e, items) {
      e.preventDefault()
      store.ctxMenu = { x: e.clientX, y: e.clientY, items }
      emit()
    }
    async function noteToSel(n) {
      if (!n.lineStart) return { path: n.path, language: langOf(n.path), lineStart: null, lineEnd: null, text: '' } // 整文件备注：按整文件引用处理
      const res = await callHost('read-file', { path: n.path })
      if (!res || res.error) { showToast('读取原文件失败：' + ((res && res.error) || '未知错误')); return null }
      const lines = decodeReadFileRes(res).text.split('\n')
      const s = Math.max(1, n.lineStart)
      const t = Math.min(lines.length, Math.max(s, n.lineEnd || s))
      return { path: n.path, language: langOf(n.path), lineStart: s, lineEnd: t, text: lines.slice(s - 1, t).join('\n') }
    }
    function onRefContext(e, r) {
      const isWhole = !r.lineStart
      const sel = { path: r.path, language: r.language || langOf(r.path), lineStart: r.lineStart, lineEnd: r.lineEnd, text: r.text || '' }
      refMenuItems(e, [
        { icon: '📋', label: isWhole ? '复制路径' : '复制', act: () => { copyText(isWhole ? r.path : sel.text); showToast(isWhole ? '路径已复制' : '代码已复制') } },
        { icon: '🌐', label: '翻译', act: () => { doTranslate(sel) } },
        { icon: '🔗', label: '引用（给AI）', act: () => { doCite(sel) } },
      ])
    }
    function onNoteContext(e, n) {
      refMenuItems(e, [
        { icon: '📋', label: '复制', act: () => { copyText(n.note || ''); showToast('备注已复制') } },
        { icon: '🌐', label: '翻译', act: () => { noteToSel(n).then((sel) => { if (sel) doTranslate(sel) }) } },
        { icon: '🔗', label: '引用（给AI）', act: () => { noteToSel(n).then((sel) => { if (sel) doCite(sel) }) } },
      ])
    }
    function ReferencesView() {
      const st = useStore()
      // 待用（chip 里挂着、随下一条消息发送）与已使用（已随消息消耗的历史记录）分区展示
      const pending = st.references.filter((r) => !r.used)
      const usedList = st.references.filter((r) => r.used)
      const citeList = pending.filter((r) => r.kind === 'cite')
      const trList = pending.filter((r) => r.kind === 'translate')
      return h('div', { className: 'cdex-sidebar', style: { width: st.sidebarW } },
        h('div', { className: 'cdex-sb-resize', title: '拖拽调整宽度（拖到最窄松手即收起）', onPointerDown: onSbResizeDown }),
        h('div', { className: 'cdex-sidebar-head' },
          h('span', null, '引用 / 备注'),
          h('button', { className: 'cdex-btn-ghost', onClick: () => { store.sidebarCollapsed = true; emit() }, title: '收起侧栏' }, '«'),
        ),
        h('div', { className: 'cdex-tree' },
          h('div', { className: 'cdex-section' }, '🔗 代码引用 (' + citeList.length + ')'),
          citeList.length === 0 ? h('div', { className: 'cdex-empty' }, '选中代码后右键「引用」。') : citeList.map((r) => RefItem(r)),
          h('div', { className: 'cdex-section' }, '🌐 翻译请求 (' + trList.length + ')'),
          trList.length === 0 ? h('div', { className: 'cdex-empty' }, '选中代码后右键「翻译」。') : trList.map((r) => RefItem(r)),
          h('div', { className: 'cdex-section' }, '🕘 已使用 (' + usedList.length + ')'),
          usedList.length === 0
            ? h('div', { className: 'cdex-empty' }, '尚无已消耗的引用。引用随消息发送即标记已使用，记录保留在此供查找。')
            : usedList.map((r) => RefItem(r)),
          h('div', { className: 'cdex-section' }, '📝 备注 (' + st.activeNotes.length + ')'),
          st.activeNotes.length === 0 ? h('div', { className: 'cdex-empty' }, '当前文件暂无备注。') : st.activeNotes.map((n) => h('div', { className: 'cdex-ref', key: n.id,
            title: '右键：复制 / 翻译 / 引用（给AI）', onContextMenu: (e) => onNoteContext(e, n) },
            h('div', { className: 'cdex-ref-head' },
              h('span', { className: 'cdex-ref-path' }, n.path, n.lineStart ? (' :' + n.lineStart + '-' + n.lineEnd) : ''),
              h('button', { className: 'cdex-btn-ghost', onClick: () => delNote(n.id) }, '✕'),
            ),
            h('div', { className: 'cdex-ref-code' }, n.note),
          )),
          h('div', { className: 'cdex-hint' }, '引用一次性使用：随消息发送即消耗（chip 清空，AI 仍可读取本次内容）。条目右键可快速复制 / 翻译 / 引用（给AI）。在输入框对 AI 说「读取/翻译我引用的代码」，AI 会调用 get_referenced_snippets 工具获取内容。'),
        ),
      )
    }
    let gutterEl = null
    let editorTaEl = null // 编辑器 textarea 当前 DOM（用于识别真挂载，避免内联 ref 每次渲染重复触发）
    function syncGutter(ta) {
      if (gutterEl) gutterEl.scrollTop = ta.scrollTop
    }
    function TabBar() {
      const st = useStore()
      return h('div', { className: 'cdex-tabs' },
        st.tabs.map((t) => h('div', { key: t.path, className: 'cdex-tab' + (st.activePath === t.path ? ' active' : ''), onClick: () => { st.activePath = t.path; loadNotes(t.path); emit() }, onContextMenu: (e) => { e.preventDefault(); onTabContext(e, t.path) } },
          h('span', null, (st.externalChanged[t.path] ? '⚡' : '') + t.name + (st.dirty[t.path] ? ' ●' : '')),
          st.externalChanged[t.path] ? h('button', { className: 'cdex-tab-close', title: '文件已在磁盘上被外部修改，点击加载新内容（会覆盖本地未保存的修改）', onClick: (e) => { e.stopPropagation(); reloadFromFile(t.path) } }, '⇩') : null,
          h('button', { className: 'cdex-tab-close', onClick: (e) => { e.stopPropagation(); requestCloseTabs([t.path]) } }, '✕'),
        )),
        h('div', { className: 'cdex-tab-actions' },
          h('button', { className: 'cdex-btn', title: '保存 (Ctrl+S)', onClick: () => saveFile() }, '保存'),
        ),
      )
    }
    function Editor() {
      const st = useStore()
      // 高亮层 innerHTML 被替换时浏览器会把 scrollTop/scrollLeft 重置为 0；每次渲染提交后
      // 从 textarea 回同步（也覆盖大文件 60ms 防抖换帧路径），杜绝输入时文本抖动。
      // 必须放在 early return 之前（Hooks 顺序约束）。
      React.useEffect(() => {
        const ta = editorTaEl
        if (!ta) return
        const layer = ta.parentNode
        if (!layer) return
        const preEl = layer.querySelector('.cdex-code-pre')
        if (preEl) { preEl.scrollTop = ta.scrollTop; preEl.scrollLeft = ta.scrollLeft }
        const gutEl = layer.parentNode ? layer.parentNode.querySelector('.cdex-gutter') : null
        if (gutEl) gutEl.scrollTop = ta.scrollTop
      })
      if (!st.activePath) {
        // 空态时显式展示当前工作区根，避免「以此文件夹为根」后误认为未切换
        return h('div', { className: 'cdex-editor' },
          h('div', { className: 'cdex-empty' },
            st.rootPath ? h('div', { className: 'cdex-empty-root', title: st.rootPath }, '当前工作区：', h('b', null, st.rootPath)) : null,
            h('div', { className: 'cdex-empty-hint', title: '从左侧资源管理器打开文件' }, '从左侧资源管理器打开文件，或'),
            h('button', { className: 'cdex-btn', onClick: openFilePicker }, '📂 打开文件'),
          ),
        )
      }
      const p = st.activePath
      const content = st.buffers[p] != null ? st.buffers[p] : ''
      const lineCount = content.split('\n').length
      const gutter = []
      for (let i = 1; i <= lineCount; i++) gutter.push(String(i))
      // 高亮 HTML（overlay 下层展示）：hljs 就绪走 hljs，否则回退自研 tokenizer
      const html = renderHighlight(p, content)
      // 滚动同步：把 pre 滚动到与 textarea 相同
      const syncOverlayScroll = (taEl) => {
        if (!taEl) return
        const preEl = taEl.parentNode ? taEl.parentNode.querySelector('.cdex-code-pre') : null
        const gutEl = taEl.parentNode ? taEl.parentNode.parentNode.querySelector('.cdex-gutter') : null
        if (preEl) { preEl.scrollTop = taEl.scrollTop; preEl.scrollLeft = taEl.scrollLeft }
        if (gutterEl) gutterEl.scrollTop = taEl.scrollTop
      }
      return h('div', { className: 'cdex-editor' },
        h(TabBar),
        h('div', { className: 'cdex-codearea' },
          h('div', { className: 'cdex-gutter', ref: (el) => { gutterEl = el } }, gutter.join('\n')),
          h('div', { className: 'cdex-code-layer' },
            h('pre', { className: 'cdex-code-pre cdex-syn-' + synThemeId(), 'aria-hidden': true, dangerouslySetInnerHTML: { __html: html } }),
            h('textarea', {
              // key 拼上加载序号：内容异步读回后 key 变化触发重挂载，defaultValue 才会生效（否则编辑区空白、与高亮层脱节）
              key: p + ':' + (st.loadSeq[p] || 0),
              className: 'cdex-code-ta',
              defaultValue: content,
              spellCheck: false,
              wrap: 'off',
              readOnly: !!(st.readOnly && st.readOnly[p]),
              ref: (el) => {
                if (!el) return
                // 仅在真正挂载时恢复滚动（换标签/内容重挂）；不抢焦点，光标由用户自己点击决定
                if (el !== editorTaEl) {
                  editorTaEl = el
                  const saved = store.scrollPos[p]
                  if (saved) {
                    try { el.scrollTop = saved.top || 0; el.scrollLeft = saved.left || 0 } catch (e) {}
                  }
                  syncOverlayScroll(el)
                }
              },
              onScroll: (e) => {
                // 记住本文件的滚动位置（切换标签后可恢复）；不触发重渲染
                const el = e.target
                store.scrollPos[p] = { top: el.scrollTop, left: el.scrollLeft }
                syncOverlayScroll(el)
              },
              onContextMenu: onEditorContext,
              onChange: (e) => {
                store.buffers[p] = e.target.value
                store.dirty[p] = e.target.value !== store.savedContent[p]
                emit()
              },
              onKeyDown: (e) => {
                if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
                  e.preventDefault()
                  openFilePicker()
                }
                if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
                  e.preventDefault()
                  saveFile()
                }
              },
            }),
          ),
        ),
      )
    }
    function StatusBar() {
      const st = useStore()
      const p = st.activePath
      const content = p && st.buffers[p] != null ? st.buffers[p] : ''
      const lines = content ? content.split('\n').length : 0
      const dirty = p && st.dirty[p]
      return h('div', { className: 'cdex-statusbar' },
        h('span', null, p ? p : '未打开文件'),
        h('span', null, p ? langOf(p) : ''),
        h('span', null, lines ? (lines + ' 行') : ''),
        h('span', null, '引用 ' + st.references.length),
        dirty ? h('span', { className: 'cdex-dirty' }, '● 未保存') : null,
        st.readOnly && st.readOnly[p] ? h('span', { className: 'cdex-dirty', title: st.readOnlyReason[p] || '' }, '🔒 只读') : null,
      )
    }
    function ContextMenu() {
      const st = useStore()
      const m = st.ctxMenu
      if (!m) return null
      const items = m.items || []
      // 视口边界自适应：菜单在点击点放不下时收进视口（底部/右侧溢出钳位），
      // 避免在最后一行右键时菜单被浏览器底边截断
      const ITEM_H = 33
      const estH = items.length * ITEM_H + 10
      const estW = 230
      let mx = m.x, my = m.y
      try {
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
        if (my + estH > vh - 8) my = Math.max(8, vh - estH - 8)
        if (mx + estW > vw - 8) mx = Math.max(8, vw - estW - 8)
      } catch (e) {}
      return h('div', { className: 'cdex-menu-backdrop', onClick: closeMenu },
        h('div', { className: 'cdex-menu', style: { left: mx, top: my }, onClick: (e) => e.stopPropagation() },
          items.map((it, i) => it.sep
            ? h('div', { key: i, className: 'cdex-menu-sep' })
            : h('div', { key: i, className: 'cdex-menu-item' + (it.disabled ? ' disabled' : ''), onClick: () => { if (it.disabled) return; try { it.act() } finally { closeMenu() } } },
              h('span', null, it.icon), h('span', null, it.label),
            )),
        ),
      )
    }
    let nameInputEl = null
    // 新建文件/文件夹、重命名 的输入弹窗（Enter 确认 / Esc 取消）
    function NameDialog() {
      const st = useStore()
      const d = st.nameDialog
      if (!d) return null
      const close = () => { st.nameDialog = null; nameInputEl = null; emit() }
      const titles = { newfile: '新建文件', newdir: '新建文件夹', rename: d.isDir ? '重命名文件夹' : '重命名文件' }
      const confirm = async () => {
        const name = (nameInputEl && nameInputEl.value || '').trim()
        if (!name) { showToast('请输入名称'); return }
        if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0) { showToast('名称不能包含路径分隔符'); return }
        if (d.mode === 'rename') {
          const to = joinPath(d.dir, name)
          const res = await callHost('fs-rename', { from: d.path, to: to })
          if (res && res.error) { showToast('重命名失败：' + res.error); close(); return }
          renameTabSync(d.path, to)
          if (store.nodes[d.dir]) await reloadDir(d.dir)
          else await refresh()
          showToast('已重命名为：' + name)
        } else {
          const full = joinPath(d.dir, name)
          const res = await callHost(d.mode === 'newfile' ? 'fs-createfile' : 'fs-mkdir', { path: full })
          if (res && res.error) { showToast('创建失败：' + res.error); close(); return }
          if (store.nodes[d.dir]) await reloadDir(d.dir)
          else await refresh()
          if (d.mode === 'newfile') await openFile(full)
          showToast('已创建：' + name)
        }
        close()
      }
      React.useEffect(() => {
        if (nameInputEl) { try { nameInputEl.focus(); nameInputEl.select() } catch (e) {} }
      }, [])
      return h('div', { className: 'cdex-modal', onClick: close },
        h('div', { className: 'cdex-modal-box', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'cdex-modal-title' }, titles[d.mode] || '输入名称', h('span', { style: { color: '#9d9d9d', fontWeight: 400 } }, ' — ', d.mode === 'rename' ? d.dir : d.dir || '')),
          h('input', { className: 'cdex-input', ref: (el) => { nameInputEl = el }, defaultValue: d.curName || '', placeholder: d.mode === 'rename' ? '输入新名称' : (d.mode === 'newfile' ? '例如 utils.js' : '例如 components'), onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); confirm() } if (e.key === 'Escape') { e.preventDefault(); close() } } }),
          h('div', { className: 'cdex-modal-actions' },
            h('button', { className: 'cdex-btn-ghost', onClick: close }, '取消'),
            h('button', { className: 'cdex-btn', onClick: confirm }, d.mode === 'rename' ? '重命名' : '创建'),
          ),
        ),
      )
    }
    // 危险操作确认弹窗（删除等）
    function ConfirmBox() {
      const st = useStore()
      const d = st.confirmBox
      if (!d) return null
      const close = () => { st.confirmBox = null; emit() }
      const ok = async () => { const fn = d.onOk; close(); if (typeof fn === 'function') { try { await fn() } catch (e) {} } }
      return h('div', { className: 'cdex-modal', onClick: close },
        h('div', { className: 'cdex-modal-box', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'cdex-modal-title' }, '⚠ 确认操作'),
          h('div', { className: 'cdex-confirm-msg' }, d.msg),
          h('div', { className: 'cdex-modal-actions' },
            h('button', { className: 'cdex-btn-ghost', onClick: close }, '取消'),
            h('button', { className: 'cdex-btn cdex-btn-danger', onClick: ok }, '确定'),
          ),
        ),
      )
    }
    let noteTa = null
    // 关闭未保存文件确认（方案 A）：保存并关闭 / 不保存 / 取消（点遮罩＝取消）。
    // 单文件精简文案；多文件列清单（>5 折叠计数）。保存失败的文件保留打开并 toast。
    function CloseConfirm() {
      const st = useStore()
      const cc = st.closeConfirm
      if (!cc) return null
      const cancel = () => { st.closeConfirm = null; emit() }
      const discard = () => { const c = st.closeConfirm; st.closeConfirm = null; emit(); closeTabsNow(c.paths, c.keepActive) }
      const n = cc.dirty.length
      return h('div', { className: 'cdex-modal', onClick: cancel },
        h('div', { className: 'cdex-modal-box', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'cdex-modal-title' }, n === 1 ? '未保存的更改' : '未保存的更改（' + n + ' 个文件）'),
          n === 1
            ? h('div', { className: 'cdex-confirm-msg' }, '是否保存对 ', h('b', null, baseName(cc.dirty[0])), ' 的更改？')
            : h('div', { className: 'cdex-confirm-msg' },
                '以下文件有未保存的更改，关闭前要保存吗？',
                h('div', { className: 'cdex-confirm-list' },
                  cc.dirty.slice(0, 5).map((p, i) => h('div', { key: i, className: 'cdex-confirm-file' }, '● ', baseName(p))),
                  n > 5 ? h('div', { className: 'cdex-confirm-more' }, '…等共 ' + n + ' 个文件') : null,
                ),
              ),
          h('div', { className: 'cdex-modal-actions' },
            h('button', { className: 'cdex-btn-ghost', onClick: cancel }, '取消'),
            h('button', { className: 'cdex-btn', onClick: discard }, '不保存'),
            h('button', { className: 'cdex-btn cdex-btn-primary', onClick: () => { confirmSaveAndClose() } }, '保存并关闭'),
          ),
        ),
      )
    }
    function NoteEditor() {
      const st = useStore()
      const ne = st.noteEditor
      if (!ne) return null
      const close = () => { st.noteEditor = null; emit() }
      const save = async () => {
        const note = noteTa ? noteTa.value : ne.note
        await callHost('add-note', { path: ne.path, lineStart: ne.lineStart, lineEnd: ne.lineEnd, note })
        close()
        loadNotes(ne.path)
        showToast('备注已保存')
      }
      const loc = ne.lineStart ? ('  (第 ' + ne.lineStart + '-' + ne.lineEnd + ' 行)') : ''
      return h('div', { className: 'cdex-modal', onClick: close },
        h('div', { className: 'cdex-modal-box', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'cdex-modal-title' }, '添加备注', h('span', { style: { color: '#9d9d9d', fontWeight: 400 } }, ' — ', ne.path, loc)),
          h('textarea', { className: 'cdex-textarea2', ref: (el) => { noteTa = el }, defaultValue: ne.note, placeholder: '在此输入备注内容…' }),
          h('div', { className: 'cdex-modal-actions' },
            h('button', { className: 'cdex-btn-ghost', onClick: close }, '取消'),
            h('button', { className: 'cdex-btn', onClick: save }, '保存'),
          ),
        ),
      )
    }
    function Workbench() {
      const st = useStore()
      React.useEffect(() => {
        refresh(); loadReferences()
        // 外部修改事件轮询：每 1 秒拉一次 host 的 fs.watch 事件队列（无打开标签时 drain 内部直接跳过）
        let alive = true
        let cancel = null
        const tick = () => {
          if (!alive) return
          drainFileEvents().then(() => {
            if (!alive || !timer || typeof timer.timeout !== 'function') return
            const d = timer.timeout(tick, 1000)
            if (typeof d === 'function') cancel = d
          })
        }
        if (timer && typeof timer.timeout === 'function') {
          const d0 = timer.timeout(tick, 1000)
          if (typeof d0 === 'function') cancel = d0
        }
        return () => { alive = false; if (cancel) { try { cancel() } catch (e) {} } }
      }, [])
      if (!st.open) return null
      const style = st.windowed
        ? { left: st.win.x, top: st.win.y, width: st.win.w, height: st.win.h, borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2,#454545)', boxShadow: '0 18px 60px rgba(0,0,0,.45)' }
        : { left: 0, top: 0, width: '100vw', height: '100vh' }
      return h('div', { className: 'cdex-workbench ' + themeClass() + ' ' + tokensClass(), style: style },
        h('div', { className: 'cdex-top', onPointerDown: onTopPointerDown },
          h('span', { className: 'cdex-top-title', title: st.rootPath || '' }, st.rootPath ? ('AI 代码编辑器 - ' + baseName(st.rootPath)) : 'AI 代码编辑器'),
          h('div', { className: 'cdex-top-spacer' }),
          h('span', { className: 'cdex-top-hint' }, st.windowed ? '拖动标题栏移动 · 右下角缩放' : ''),
          h('button', { className: 'cdex-btn-ghost', title: '打开文件 (Ctrl+P)', onClick: openFilePicker }, '📂'),
          h('button', { className: 'cdex-btn-ghost', title: st.windowed ? '全屏' : '还原窗口', onClick: () => { st.windowed = !st.windowed; emit() } }, st.windowed ? '⛶' : '🗗'),
        ),
        h('div', { className: 'cdex-main' },
          h(ActivityBar),
          st.sidebarCollapsed ? h('div', { className: 'cdex-sb-expand', title: '展开侧栏', onClick: () => { st.sidebarCollapsed = false; emit() } }, '»') : (st.view === 'files' ? h(FileTree) : h(ReferencesView)),
          h(Editor),
        ),
        h(AiInput),
        h(StatusBar),
        st.windowed ? h('div', { className: 'cdex-resize', onPointerDown: onResizePointerDown }) : null,
        st.filePickerOpen ? h(FilePicker) : null,
        st.ctxMenu ? h(ContextMenu) : null,
        st.noteEditor ? h(NoteEditor) : null,
        st.nameDialog ? h(NameDialog) : null,
        st.closeConfirm ? h(CloseConfirm) : null,
        st.confirmBox ? h(ConfirmBox) : null,
        st.toast ? h(Toast) : null,
      )
    }

    /* ============ 右侧停靠模式（feature/native-layout） ============
       code UI 固定占右侧；DSH 壳层帧（[data-slot=root] 下带 grid-template-columns
       内联样式的 Grid 帧）加 margin-right 推挤，聊天区留在左侧并排。
       左缘手柄拖宽；会话头按钮开关。定位用语义属性 + 内联样式，不依赖哈希类名。 */
    function findShellFrame() {
      try {
        const root = document.querySelector('[data-slot=root]')
        return (root && root.querySelector('[style*="grid-template-columns"]')) || null
      } catch (e) { return null }
    }
    // 停靠面板拖到足够窄（<80px）松手 -> 自动切回 dsh UI（与文件树侧栏 <140px 收起同款手感），
    // 宽度还原为拖前值（至少 280px），下次展开不残留细条。
    const DOCK_AUTO_HIDE_WIDTH = 80
    function onDockResizeDown(e) {
      e.preventDefault()
      const handle = e.currentTarget
      const sw = store.dockW
      const px = e.clientX
      try { handle.setPointerCapture(e.pointerId) } catch (err) {}
      function detach() {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', detach)
        handle.removeEventListener('pointercancel', detach)
      }
      function move(ev) {
        // 不设硬下限：拖到比 80px 更窄的区间时文字只会被截断（见上方 nowrap 规则）；
        // 一旦宽度跌破 80px 就视为用户想收掉 code UI —— 直接切回 dsh UI 并结束本次拖拽。
        const next = sw + (px - ev.clientX)
        if (next < DOCK_AUTO_HIDE_WIDTH) {
          detach()
          store.dockW = Math.max(280, sw)
          toggleUiMode('native')
          return
        }
        store.dockW = Math.min(next, vw - 420)
        emit()
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', detach)
      handle.addEventListener('pointercancel', detach)
    }

    // 文件树右缘拖宽：拖到足够窄（<140px）松手 -> 整体收起（宽度还原为拖前值，下次展开不残留）
    function onSbResizeDown(e) {
      e.preventDefault()
      const handle = e.currentTarget
      const sw = store.sidebarW
      const px = e.clientX
      try { handle.setPointerCapture(e.pointerId) } catch (err) {}
      function move(ev) {
        store.sidebarW = Math.max(60, sw + (ev.clientX - px))
        emit()
      }
      function up() {
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
        if (store.sidebarW < 140) {
          store.sidebarCollapsed = true
          store.sidebarW = Math.max(180, sw)
        }
        emit()
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
    }

    function DockToggle() {
      const st = useStore()
      return h('button', {
        className: 'cdex-dock-toggle' + (st.dockOpen ? ' active' : ''),
        title: '打开 / 收起 code UI 编辑器',
        onClick: () => { toggleUiMode(st.dockOpen ? 'native' : 'codeui') },
      }, '⌨ code UI')
    }
    function DockPanel() {
      const st = useStore()
      React.useEffect(() => {
        refresh(); loadReferences()
        let alive = true
        let cancel = null
        const tick = () => {
          if (!alive) return
          drainFileEvents().then(() => {
            if (!alive || !timer || typeof timer.timeout !== 'function') return
            const d = timer.timeout(tick, 1000)
            if (typeof d === 'function') cancel = d
          })
        }
        if (timer && typeof timer.timeout === 'function') {
          const d0 = timer.timeout(tick, 1000)
          if (typeof d0 === 'function') cancel = d0
        }
        return () => { alive = false; if (cancel) { try { cancel() } catch (e) {} } }
      }, [])
      // 推挤 DSH 壳层帧：开 = 按面板宽度加 margin-right；关 / 卸载 = 还原
      React.useEffect(() => {
        const frame = findShellFrame()
        if (frame) frame.style.marginRight = st.dockOpen ? st.dockW + 'px' : ''
        return () => { const f = findShellFrame(); if (f) f.style.marginRight = '' }
      }, [st.dockOpen, st.dockW])
      if (!st.dockOpen) return null
      return h('div', { className: 'cdex-dock ' + themeClass() + ' ' + tokensClass(), style: { width: st.dockW } },
        h('div', { className: 'cdex-dock-grip', title: '拖拽调整宽度', onPointerDown: onDockResizeDown }),
        h('div', { className: 'cdex-nativeview-top' },
          h('span', { className: 'cdex-top-title', title: st.rootPath || '' }, st.rootPath ? ('code UI · ' + baseName(st.rootPath)) : 'code UI'),
          h('div', { className: 'cdex-top-spacer' }),
          h('button', { className: 'cdex-btn-ghost', title: '打开文件 (Ctrl+P)', onClick: openFilePicker }, '📂'),
          h('button', { className: 'cdex-btn-ghost', title: '收起 code UI', onClick: () => toggleUiMode('native') }, '✕'),
        ),
        h('div', { className: 'cdex-main' },
          h(ActivityBar),
          st.sidebarCollapsed ? h('div', { className: 'cdex-sb-expand', title: '展开侧栏', onClick: () => { st.sidebarCollapsed = false; emit() } }, '»') : (st.view === 'files' ? h(FileTree) : h(ReferencesView)),
          h(Editor),
        ),
        h(StatusBar),
        st.filePickerOpen ? h(FilePicker) : null,
        st.ctxMenu ? h(ContextMenu) : null,
        st.noteEditor ? h(NoteEditor) : null,
        st.nameDialog ? h(NameDialog) : null,
        st.closeConfirm ? h(CloseConfirm) : null,
        st.confirmBox ? h(ConfirmBox) : null,
        st.toast ? h(Toast) : null,
      )
    }

    /* ============ §8 装配与 slot 注册（受「启用开关」控制，可动态挂/卸载） ============ */
    // 开关存 host 端 settings（enabled 字段，持久化）。默认启用：
    // get-self 失败 / 字段缺失（旧 host）时绝不隐藏编辑器，只有明确 enabled===false 才不挂载。
    let unmountEditorFns = null
    let layoutMode = 'dock'    // dock(右侧停靠,默认) / float(悬浮窗口)：编辑器以哪种布局呈现
    let toggleStyle = 'bar'    // bar(悬浮模式条,默认) / header(会话头 ⌨ 按钮)：用哪种按钮切换界面
    // chip 显示标签：编号 + 短标签；翻译类加 🌐 前缀与代码引用区分
    function chipLabelFor(r) {
      const hit = numberedPendingRefs().find((x) => x.r.id === r.id)
      const num = hit ? hit.n : '?'
      return (r.kind === 'translate' ? '🌐' : '') + num + ':' + tagLabel(r)
    }
    // 草稿中的引用标签在编辑器里只占一个位置，插入时使用同一快照的版本号和末尾坐标。
    function draftEnd(snap) {
      if (!snap || !Number.isSafeInteger(snap.draftRev) || typeof snap.draft !== 'string') return null
      if (snap.phase && snap.phase !== 'plain' && snap.phase !== 'claimed') return null
      let end = snap.draft.length
      for (const item of snap.occurrences || []) {
        if (!item || !Number.isSafeInteger(item.length) || item.length < 1) return null
        end -= item.length - 1
      }
      return end < 0 ? null : { start: end, end, draftRev: snap.draftRev }
    }
    function insertRefChipDirect(r) {
      try {
        const conversation = ctx.get('conversation')
        const inputHub = conversation && conversation.input
        if (!inputHub || typeof inputHub.shell !== 'function') return false
        const sid = store.inputSessionId
        if (!sid) return false
        const shell = inputHub.shell(sid)
        const span = draftEnd(shell && shell.snapshot)
        if (!span) return false
        const label = chipLabelFor(r)
        const insert = { source: 'code-ui', ref: JSON.stringify({ id: r.id, path: r.path, lineStart: r.lineStart, lineEnd: r.lineEnd, kind: r.kind }), label: label, appearance: 'file', clipboardText: label }
        // 0.2.0-rc.x：优先走 shell.insertReference 公共契约（span-CAS，Lexical 离散更新，
        // 立即渲染）。旧路径（inputTriggers.live.controllers.get(sid)）在 0.2.0 上失效——
        // controllers 改按 SessionBinding 对象键控，字符串 sid 取不到 controller，
        // chip 插不进去，发送时才由 submit 补丁附带指针（表现为「引用回车才出现」）。
        if (typeof shell.insertReference === 'function') {
          return shell.insertReference(insert, span) === true
        }
        const inputTriggers = store.inputTriggers
        if (!inputTriggers || !inputTriggers.live || !inputTriggers.live.controllers) return false
        const controller = inputTriggers.live.controllers.get(sid)
        if (!controller || typeof controller.execute !== 'function') return false
        return controller.execute({ insert: insert }, span) === true
      } catch (e) { return false }
    }
    // chip ref（JSON 串）→ 引用数据；解析失败返回 null
    function parseChipRef(refJson) {
      try {
        const r = JSON.parse(refJson)
        if (!r || !r.path) return null
        return r
      } catch (e) { return null }
    }
    function chipShortLabel(r) {
      const name = baseName(r.path)
      return r.lineStart && r.lineEnd ? name + ':' + r.lineStart + '-' + r.lineEnd : name
    }
    // chip → 模型侧文本：与消息指针条目同格式（AI 侧读取口径一致）
    function formatRefModelLine(r) {
      if (r.kind === 'translate') {
        return r.lineStart
          ? '- 翻译引用 ' + baseName(r.path) + ':' + r.lineStart + '-' + r.lineEnd + '（' + r.path + '）'
          : '- 翻译引用 ' + baseName(r.path) + '（' + r.path + '）'
      }
      return r.lineStart
        ? '- 代码引用 ' + baseName(r.path) + ':' + r.lineStart + '-' + r.lineEnd + '（' + r.path + '）'
        : '- 文件引用 ' + baseName(r.path) + '（整文件，绝对路径：' + r.path + '）'
    }
    function mountEditor() {
      if (unmountEditorFns) return
      const disposers = []
      // 空白会话隐藏会话头。输入区在新旧会话中都提供当前会话的输入接口。
      disposers.push(slots.inject('conversation.input.dock', () => slots.register(
        { name: 'conversation.input.dock', id: 'cdex-input-bridge', order: 9999, label: '' },
        (props) => h(InputBridge, props),
      )))
      // 消息区引用卡：观察宿主对话区，把带 [code UI] 指针的用户消息补挂引用卡（卸载时连卡移除）
      disposers.push(observeRefCards())
      // 已发消息引用标签蓝色着色：观察宿主对话区，把气泡里的 `N:文件:起-止` 文本包成蓝色 chip
      disposers.push(observeSentChips())
      // —— 路线A原型：@ 菜单行内引用 chip（宿主 ReferenceChipNode 装饰器）——
      // 注册官方触发源：输入框打 @ 弹菜单出现「code UI 引用」分组（与 @file 同菜单），
      // 选中即在光标处插入行内 chip；发送时宿主调 codec.serialize 把每颗 chip 在原位
      // 展开成模型文本（这里 = 与指针条目同格式的引用行）。chip 携带的引用不走自动
      // 附带（防重复），消耗仍随消息（consumePendingRefs 标记 used，记录保留）。
      // 已知原型局限：chip 在草稿里被删掉后 chipRefs 未同步，该引用本次不自动附带。
      // inputTriggers 服务由 dsh-client-ui-input-trigger 在 client 启动期注册，插件
      // client 可能先于它启动——ctx.get 会拿到 undefined 静默跳过，改用 inject 等待。
      if (!store.chipRefs) store.chipRefs = new Set()
      ctx.inject(['inputTriggers'], (scope) => {
        try {
          const inputTriggers = scope.inputTriggers
          if (!inputTriggers || typeof inputTriggers.registerSource !== 'function') return
          store.inputTriggers = inputTriggers
          disposers.push(ctx.effect(() => inputTriggers.registerSource({
            trigger: '@',
            name: 'code-ui',
            showGroupTitle: true,
            order: 100,
            candidates: (session, req) => {
              const pend = numberedPendingRefs()
              if (pend.length === 0) return Promise.resolve([])
              const query = String((req && req.query) || '').toLowerCase()
              return Promise.resolve(pend
                .filter((x) => !query || tagLabel(x.r).toLowerCase().indexOf(query) >= 0 || baseName(x.r.path).toLowerCase().indexOf(query) >= 0)
                .map((x) => ({
                  name: (x.r.kind === 'translate' ? '🌐' : '') + x.n + ':' + tagLabel(x.r),
                  description: x.r.path,
                  icon: 'file',
                  section: 'code UI 引用',
                  value: x.r.id,
                })))
            },
            onPick: (arg) => {
              const r = store.references.find((x) => x.id === arg.candidate.value)
              if (!r) return undefined
              store.chipRefs.add(r.id)
              emit()
              // ref 字段封入完整引用数据（JSON）：chip 自包含，serialize 不依赖 client store——
              // 硬刷新/重启后草稿恢复的 chip 仍能正确展开（对齐 @file 的 ref=mention 自包含设计）
              const label = chipLabelFor(r)
              return { insert: { source: 'code-ui', ref: JSON.stringify({ id: r.id, path: r.path, lineStart: r.lineStart, lineEnd: r.lineEnd, kind: r.kind }), label: label, appearance: 'file', clipboardText: label } }
            },
            codec: {
              clipboardText: (refJson) => {
                const r = parseChipRef(refJson)
                return r ? chipShortLabel(r) : String(refJson)
              },
              // 发送后保留 chip 标签文本（如 `2:package.json:2-3`）：消息里看得见引用了什么，
              // 不再展开成大段指针，也不进 [code UI] 块——AI 侧仍靠宿主 systemPrompt
              // section 获知全部引用并调 get_referenced_snippets 读取。编号取发送时刻冻结的 seq。
              serialize: async (refJson) => {
                const r = parseChipRef(refJson)
                if (!r) return '（code UI 引用数据无效: ' + refJson + '）'
                const full = store.references.find((x) => x.id === r.id)
                const pendHit = numberedPendingRefs().find((x) => x.r.id === r.id)
                const num = (full && full.seq) || (pendHit && pendHit.n) || '?'
                return (r.kind === 'translate' ? '🌐' : '') + num + ':' + tagLabel(full || r)
              },
            },
          }), 'code-ui: @ 引用源原型'))
        } catch (e) {}
      })
      // 切换按钮：按用户选择注册（与布局模式解耦，任意组合）
      if (toggleStyle === 'bar') {
        // 悬浮模式条：可拖动横条，两键切换 code UI / dsh UI
        disposers.push(slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'cdex-mode-tabs', order: 5, label: '界面模式' },
          () => h(ModeTabs, null),
        )))
      } else {
        // 会话头 ⌨ 按钮：点击在 code UI / dsh UI 之间切换
        disposers.push(slots.inject('conversation.session.header.actions', () => slots.register(
          { name: 'conversation.session.header.actions', id: 'cdex-codeui-toggle', order: 9998, label: 'code UI' },
          () => h(DockToggle, null),
        )))
      }
      // 编辑器布局：按布局模式注册
      if (layoutMode === 'float') {
        // 悬浮窗口：可拖拽悬浮工作台（含自带 AI 输入框，悬浮时盖住 DSH 输入条）
        disposers.push(slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'cdex-workbench', order: 10, label: '代码编辑器' },
          () => h(Workbench, null),
        )))
      } else {
        // 右侧停靠（默认）：固定右缘停靠面板（AI 输入用 DSH 原生输入条）
        disposers.push(slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'cdex-dock', order: 10, label: 'code UI 停靠面板' },
          () => h(DockPanel, null),
        )))
      }
      unmountEditorFns = () => { disposers.forEach((d) => { try { d() } catch (e) {} }) }
    }
    function unmountEditor() {
      if (!unmountEditorFns) return
      try { unmountEditorFns() } catch (e) {}
      unmountEditorFns = null
    }
    // 卡片里切换布局 -> set-layout 成功后调用：卸载旧挂载、按新模式重挂（即时生效，无需刷新）
    function applyLayout(v) {
      const next = (v === 'float') ? 'float' : 'dock'
      if (next === layoutMode) return
      layoutMode = next
      if (unmountEditorFns) { unmountEditor(); mountEditor() }
    }
    // 卡片里切换切换按钮样式 -> set-toggle 成功后调用：换一种切换按钮（即时生效，无需刷新）
    function applyToggleStyle(v) {
      const next = (v === 'bar') ? 'bar' : 'header'
      if (next === toggleStyle) return
      toggleStyle = next
      if (unmountEditorFns) { unmountEditor(); mountEditor() }
    }
    // 界面模式（codeui=显示编辑器 / native=dsh UI）：统一驱动两种布局的显示状态。
    // applyUiMode 只改 store；toggleUiMode 供界面入口（模式条/⌨/✕/↩）用：改 store + 静默持久化。
    function applyUiMode(v) {
      const show = v !== 'native'
      store.open = show
      store.dockOpen = show
      emit()
    }
    function toggleUiMode(v) {
      applyUiMode(v)
      callHost('set-uimode', { uiMode: v }).catch(() => {})
    }
    // 卡片里切换开关 -> set-enabled 成功后调用：立即挂/卸载编辑器（无需刷新页面、无需重启 DSH）
    function applyEnabled(v) {
      if (v) mountEditor()
      else unmountEditor()
    }
    // 启动时先查开关/主题/布局/界面模式/切换按钮再挂载（新装默认：启用+跟随DSH+停靠+隐藏+悬浮模式条；
    // RPC 失败回退到「可见+会话头按钮」保证可发现性）
    callHost('get-self').then((r) => {
      if (r && !r.error) {
        selfVersion = String(r.version || '')
        synThemePref = (typeof r.synTheme === 'string' && SYN_THEMES.some((x) => x[0] === r.synTheme)) ? r.synTheme : 'auto'
        setThemeMode(r.theme)
        layoutMode = (r.layout === 'float') ? 'float' : 'dock'
        toggleStyle = (r.toggle === 'header') ? 'header' : 'bar'
        applyUiMode(r.uiMode === 'codeui' ? 'codeui' : 'native')
        applyEnabled(!(r.enabled === false))
      } else {
        setThemeMode('dsh')
        layoutMode = 'dock'
        toggleStyle = 'header'
        applyUiMode('codeui')
        applyEnabled(true)
      }
    }).catch(() => { setThemeMode('dsh'); layoutMode = 'dock'; toggleStyle = 'header'; applyUiMode('codeui'); applyEnabled(true) })

    /* ---- 插件配置卡片（settings.plugin.item）：信息 + 检查更新 / 一键更新 / 本地包更新 ---- */
    function PluginConfigCard() {
      const [cardOpen, setCardOpen] = React.useState(false)
      const [self, setSelf] = React.useState(null)
      const [chk, setChk] = React.useState(null)
      const [run, setRun] = React.useState(null)
      const [localPath, setLocalPath] = React.useState('')
      const [enabling, setEnabling] = React.useState(false)
      const [theming, setTheming] = React.useState(false)
      const [uishing, setUishing] = React.useState(false)
      const [toggling, setToggling] = React.useState(false)
      const [synTheming, setSynTheming] = React.useState(false)
      const lastPayloadRef = React.useRef(null)
      const pollDisposeRef = React.useRef(null)

      // 编辑器主题：写 host settings 持久化；成功后立即换肤
      function setTheme(m) {
        if (!self || theming) return
        setTheming(true)
        callHost('set-theme', { theme: m }).then((r) => {
          setTheming(false)
          if (r && !r.error) {
            setSelf(Object.assign({}, self, { theme: m }))
            setThemeMode(m)
            showToast('主题已切换：' + (m === 'system' ? '跟随系统' : m === 'light' ? '浅色' : '深色'))
          } else {
            showToast('切换失败：' + ((r && r.error) || '未知错误'))
          }
        })
      }

      // 语法配色：写 host settings 持久化；成功后立即换主题类
      function setSynTheme(m) {
        if (!self || synTheming) return
        setSynTheming(true)
        callHost('set-syn-theme', { synTheme: m }).then((r) => {
          setSynTheming(false)
          if (r && !r.error) {
            setSelf(Object.assign({}, self, { synTheme: m }))
            synThemePref = m
            showToast('语法配色已切换：' + (m === 'auto' ? '自动（随明暗）' : ((SYN_THEMES.find((x) => x[0] === m) || [null, m])[1])))
          } else {
            showToast('切换失败：' + ((r && r.error) || '未知错误'))
          }
        })
      }

      // 编辑器界面（三态，合并原「布局模式 × 界面模式」）：
      // dock=右侧停靠 / float=悬浮窗口 / hidden=隐藏(dsh UI，内部记住当前布局，切回原样恢复)
      function setUiShape(v) {
        if (!self || uishing) return
        const curLayout = (self.layout === 'float') ? 'float' : 'dock'
        const curHidden = self.uiMode === 'native'
        if (v === 'hidden') {
          if (curHidden) return
          setUishing(true)
          callHost('set-uimode', { uiMode: 'native' }).then((r) => {
            setUishing(false)
            if (r && !r.error) {
              setSelf(Object.assign({}, self, { uiMode: 'native' }))
              applyUiMode('native')
              showToast('编辑器已隐藏（dsh UI）')
            } else { showToast('切换失败：' + ((r && r.error) || '未知错误')) }
          })
          return
        }
        const needLayout = curLayout !== v
        const needShow = curHidden
        if (!needLayout && !needShow) return
        setUishing(true)
        const next = Object.assign({}, self, { layout: v, uiMode: 'codeui' })
        const step = () => {
          callHost('set-uimode', { uiMode: 'codeui' }).then((r2) => {
            setUishing(false)
            if (r2 && !r2.error) {
              setSelf(next)
              applyUiMode('codeui')
              showToast('编辑器界面：' + (v === 'dock' ? '右侧停靠' : '悬浮窗口'))
            } else { showToast('切换失败：' + ((r2 && r2.error) || '未知错误')) }
          })
        }
        if (needLayout) {
          callHost('set-layout', { layout: v }).then((r1) => {
            if (r1 && !r1.error) { applyLayout(v); step() }
            else { setUishing(false); showToast('切换失败：' + ((r1 && r1.error) || '未知错误')) }
          })
        } else { step() }
      }

      // 切换按钮样式：写 host settings 持久化；成功后立即换一种切换按钮
      function setToggle(m) {
        if (!self || toggling) return
        setToggling(true)
        callHost('set-toggle', { toggle: m }).then((r) => {
          setToggling(false)
          if (r && !r.error) {
            setSelf(Object.assign({}, self, { toggle: m }))
            applyToggleStyle(m)
            showToast('切换按钮已改为：' + (m === 'bar' ? '悬浮模式条' : '会话头按钮'))
          } else {
            showToast('切换失败：' + ((r && r.error) || '未知错误'))
          }
        })
      }

      // 编辑器开关：写 host settings 持久化；成功后立即挂/卸载编辑器 UI
      function toggleEnabled() {
        if (!self || enabling) return
        const next = self.enabled === false
        setEnabling(true)
        callHost('set-enabled', { enabled: next }).then((r) => {
          setEnabling(false)
          if (r && !r.error) {
            setSelf(Object.assign({}, self, { enabled: next }))
            applyEnabled(next)
            showToast(next ? '已启用编辑器（立即生效）' : '已禁用编辑器（立即生效）')
          } else {
            showToast('切换失败：' + ((r && r.error) || '未知错误'))
          }
        })
      }

      function stopPoll() {
        if (pollDisposeRef.current) { try { pollDisposeRef.current() } catch (e) {} pollDisposeRef.current = null }
      }
      React.useEffect(() => stopPoll, [])
      React.useEffect(() => {
        if (!cardOpen) return
        if (!self) callHost('get-self').then((r) => { if (r && !r.error) setSelf(r) })
        if (!chk) doCheck()
      }, [cardOpen])

      function doCheck() {
        setChk({ checking: true })
        callHost('check-update').then((r) => {
          setChk(r && !r.error ? r : { error: (r && r.error) || '检查失败，host 端可能仍是旧版本（需重启 DSH）' })
        })
      }

      function startUpdate(payload) {
        lastPayloadRef.current = payload
        setRun({ active: true, done: false, phase: 'starting', lines: [] })
        callHost('perform-update', payload).then((r) => {
          if (!r || r.error) {
            setRun({ active: false, done: true, ok: false, error: (r && r.error) || '无法启动更新', hint: r && r.error && /未知端点/.test(r.error) ? 'host 端仍是旧版本：请先重启 DSH 再使用更新功能' : '', lines: [] })
            return
          }
          pollProgress()
        })
      }
      function pollProgress() {
        callHost('get-update-progress').then((r) => {
          if (!r || r.error) return
          setRun(r)
          if (r.active) {
            if (timer && typeof timer.timeout === 'function') {
              stopPoll()
              const d = timer.timeout(pollProgress, 900)
              pollDisposeRef.current = (typeof d === 'function') ? d : null
            }
          } else {
            stopPoll()
          }
        })
      }

      // —— 危险区：卸载插件（两击确认 → uninstall-self → 轮询 get-uninstall-progress）——
      const [uninst, setUninst] = React.useState(null)
      const [uninstBusy, setUninstBusy] = React.useState(false)
      const [uninstConfirm, setUninstConfirm] = React.useState(false)
      const uninstPollRef = React.useRef(null)
      function stopUninstPoll() {
        if (uninstPollRef.current) { try { uninstPollRef.current() } catch (e) {} uninstPollRef.current = null }
      }
      React.useEffect(() => stopUninstPoll, [])
      function pollUninstall() {
        callHost('get-uninstall-progress').then((r) => {
          if (!r || r.error) return
          setUninst(r)
          if (r.active) {
            if (timer && typeof timer.timeout === 'function') {
              stopUninstPoll()
              const d = timer.timeout(pollUninstall, 1200)
              uninstPollRef.current = (typeof d === 'function') ? d : null
            }
          } else {
            stopUninstPoll()
            setUninstBusy(false)
            if (r.done && r.ok && !r.alreadyGone) showToast('已从 profile 移除 dsh-code-ui，重启 DSH 后彻底生效')
          }
        })
      }
      function startUninstall() {
        if (uninstBusy) return
        setUninstBusy(true)
        setUninst({ active: true, done: false, phase: 'starting', lines: [] })
        callHost('uninstall-self').then((r) => {
          if (!r || r.error) {
            const msg = (r && r.error) || '无法启动卸载'
            const noEp = /未知端点|no active Remote method exports|invalid RPC target|invocation-unavailable/.test(msg)
            setUninst({ active: false, done: true, ok: false, code: noEp ? 'NO_ENDPOINT' : 'START_FAILED',
              error: msg,
              hint: noEp ? '运行中的 host 端是旧版本（无自卸载端点）。请先用「检查更新」升级插件（或本地包装新版），重启 DSH 后再卸载。' : '',
              manualSteps: noEp
                ? ['先用本卡片的更新功能升级到 v1.5.3+，重启 DSH', '或手动卸载：dsh plugin --profile web remove dsh-code-ui']
                : ['稍后重试；反复失败请重启 DSH 后再试'] })
            setUninstBusy(false)
            return
          }
          pollUninstall()
        })
      }
      function onUninstallClick() {
        if (uninstBusy) return
        if (!uninstConfirm) {
          setUninstConfirm(true)
          setTimeout(() => setUninstConfirm(false), 5000) // 5 秒不点第二下自动回弹
          return
        }
        setUninstConfirm(false)
        startUninstall()
      }

      const cur = (self && self.version) || (chk && chk.current) || '?'
      const started = !!(run && !run.done)
      // 更新已成功、等待重启：更新类按钮文案临时改为「需重启 DSH 生效」，用户一眼可见
      const updated = !!(run && run.done && run.ok)
      let checkLine = null
      if (chk && chk.checking) checkLine = h('p', { className: 'cdx-pc-note' }, '检查中…')
      else if (chk && chk.error) checkLine = h('p', { className: 'cdx-pc-err' }, chk.error)
      else if (chk && chk.notPublished) checkLine = h('p', { className: 'cdx-pc-note' }, '尚未发布到 npm（registry 404）。发布后可在线检查更新；当前可用下方「本地包更新」。')
      else if (chk && chk.updateAvailable) checkLine = h('p', { className: 'cdx-pc-note' }, '有新版本可用，见下方。')
      else if (chk && chk.latest) checkLine = h('p', { className: 'cdx-pc-ok' }, '✓ 已是最新（v' + chk.current + '）')

      // 结构与样式逐条对齐宿主 PluginCard：li + 头部按钮(名称/描述两行 + 徽章 + 旋转 chevron) + body(上边框、左右 16px 缩进)
      return h('li', { className: 'cdx-pc-card' + (cardOpen ? ' cdx-pc-card-open' : '') },
        h('button', {
          type: 'button',
          className: 'cdx-pc-header',
          'aria-expanded': cardOpen,
          'aria-label': (cardOpen ? '收起' : '展开') + ': dsh-code-ui',
          onClick: () => setCardOpen(!cardOpen),
        },
          h('span', { className: 'cdx-pc-headtext' },
            h('span', { className: 'cdx-pc-name' }, 'dsh-code-ui'),
            h('span', { className: 'cdx-pc-desc' }, 'Cursor 风格 AI 代码编辑器插件：文件树、多标签、语法高亮、引用/翻译给 AI'),
          ),
          cur !== '?' ? h('span', { className: 'cdx-pc-badge' }, 'v' + cur) : null,
          IconChevronDown
            ? h(IconChevronDown, { className: 'cdx-pc-chevron' + (cardOpen ? ' cdx-pc-chevron-open' : '') })
            : h('span', { className: 'cdx-pc-chevron' + (cardOpen ? ' cdx-pc-chevron-open' : '') }, '▾'),
        ),
        cardOpen ? h('div', { className: 'cdx-pc-body' },
          // 字段零：编辑器启用开关
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '编辑器开关（页面入口 + 编辑器整体）'),
              h('button', {
                type: 'button',
                className: 'cdx-pc-btn ' + (self && self.enabled !== false ? 'cdx-pc-btn-outline' : 'cdx-pc-btn-primary'),
                disabled: !self || enabling,
                onClick: toggleEnabled,
              }, enabling ? '切换中…' : (self && self.enabled !== false ? '已启用 · 点击禁用' : '已禁用 · 点击启用')),
            ),
            h('p', { className: 'cdx-pc-note' }, '切换立即生效（实时挂载/卸载编辑器），无需重启 DSH，也无需刷新页面；若个别界面未跟着变化，普通刷新（F5）即可。开关状态持久化保存。'),
          ),
          // 字段：编辑器主题
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '编辑器主题'),
              h('span', { className: 'cdx-pc-head' },
                ['dsh', 'system', 'light', 'dark'].map((m) => h('button', {
                  key: m,
                  type: 'button',
                  className: 'cdx-pc-btn ' + (((self && self.theme) || 'dsh') === m ? 'cdx-pc-btn-primary' : 'cdx-pc-btn-outline'),
                  disabled: !self || theming,
                  onClick: () => setTheme(m),
                }, m === 'dsh' ? '跟随 DSH' : m === 'system' ? '跟随系统' : m === 'light' ? '浅色' : '深色')),
              ),
            ),
            h('p', { className: 'cdx-pc-note' }, '「跟随 DSH」随 DSH 整体外观（默认）；「跟随系统」随操作系统浅色/深色实时切换；浅色/深色为强制指定。切换立即生效，仅作用于编辑器界面，选择持久化保存。'),
          ),
          // 字段：语法配色（highlight.js 主题）
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '语法配色'),
              h('span', { className: 'cdx-pc-head' },
                [{ id: 'auto', name: '自动' }].concat(SYN_THEMES.map((x) => ({ id: x[0], name: x[1] }))).map((t) => h('button', {
                  key: t.id,
                  type: 'button',
                  className: 'cdx-pc-btn ' + (((self && self.synTheme) || 'auto') === t.id ? 'cdx-pc-btn-primary' : 'cdx-pc-btn-outline'),
                  disabled: !self || synTheming,
                  onClick: () => setSynTheme(t.id),
                }, t.name)),
              ),
            ),
            h('p', { className: 'cdx-pc-note' }, '代码语法高亮的配色（highlight.js，193 种语言）。「自动」（默认）随编辑器明暗在 GitHub / GitHub Dark 间切换；其余为固定主题，可与明暗任意搭配。编辑器底色与界面风格仍由「编辑器主题」管理。切换即时生效，持久化保存。'),
          ),
          // 字段：编辑器界面（三态，合并原「布局模式 × 界面模式」）
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '编辑器界面'),
              h('span', { className: 'cdx-pc-head' },
                (function () {
                  const curLayout = ((self && self.layout) === 'float') ? 'float' : 'dock'
                  const cur = (self && self.uiMode) === 'native' ? 'hidden' : curLayout
                  return ['dock', 'float', 'hidden'].map((m) => h('button', {
                    key: m,
                    type: 'button',
                    className: 'cdx-pc-btn ' + (cur === m ? 'cdx-pc-btn-primary' : 'cdx-pc-btn-outline'),
                    disabled: !self || uishing,
                    onClick: () => setUiShape(m),
                  }, m === 'dock' ? '右侧停靠' : m === 'float' ? '悬浮窗口' : '隐藏（dsh UI）'))
                })(),
              ),
            ),
            h('p', { className: 'cdx-pc-note' }, '「隐藏（dsh UI）」为默认：新装不自动占屏，⌨ / 模式条 / ✕ 随时唤回，隐藏期间记住当前布局、切回原样恢复；「右侧停靠」code UI 固定占屏幕右侧、与聊天并排（默认布局）；「悬浮窗口」为可拖拽的浮动编辑器窗口、含自带输入框。切换即时生效，持久化保存。'),
          ),
          // 字段：切换按钮
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '切换按钮'),
              h('span', { className: 'cdx-pc-head' },
                ['header', 'bar'].map((m) => h('button', {
                  key: m,
                  type: 'button',
                  className: 'cdx-pc-btn ' + (((self && self.toggle) || 'bar') === m ? 'cdx-pc-btn-primary' : 'cdx-pc-btn-outline'),
                  disabled: !self || toggling,
                  onClick: () => setToggle(m),
                }, m === 'header' ? '会话头按钮' : '悬浮模式条')),
              ),
            ),
            h('p', { className: 'cdx-pc-note' }, '选择用哪种按钮在 code UI 与 dsh UI 之间切换：「悬浮模式条」为屏幕上方可拖动的横条（code UI / dsh UI 两键，默认）；「会话头按钮」在会话标题栏显示 ⌨ code UI。与布局模式无关，可任意组合，选择持久化保存。'),
          ),
          // 字段一：在线检查更新
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '在线检查更新'),
              h('button', { type: 'button', className: 'cdx-pc-btn cdx-pc-btn-outline', disabled: !!(chk && chk.checking) || started, onClick: doCheck }, '检查更新'),
            ),
            checkLine,
          ),
          // 字段二：一键更新（有新版本时）
          chk && chk.updateAvailable ? h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, h('span', { className: 'cdx-pc-new' }, '🆕 有新版本：v' + chk.current + ' -> v' + chk.latest)),
              h('button', { type: 'button', className: 'cdx-pc-btn ' + (updated ? 'cdx-pc-btn-outline' : 'cdx-pc-btn-primary'), disabled: started || updated, onClick: () => startUpdate({ source: 'registry', version: chk.latest }) }, updated ? '需重启 DSH 生效' : '一键更新到 v' + chk.latest),
            ),
          ) : null,
          // 字段三：本地包更新
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '本地包更新（开发期 / 未发布时）'),
              h('button', { type: 'button', className: 'cdx-pc-btn ' + (updated ? 'cdx-pc-btn-outline' : 'cdx-pc-btn-outline'), disabled: started || updated || !localPath.trim(), onClick: () => startUpdate({ source: 'local', path: localPath.trim() }) }, updated ? '需重启 DSH 生效' : '安装本地包'),
            ),
            h('div', { className: 'cdx-pc-head' },
              h('input', {
                className: 'cdx-pc-input',
                placeholder: 'D:\\...\\dsh-code-ui-1.1.2.tgz（npm pack 产出的 .tgz 绝对路径）',
                value: localPath,
                onChange: (e) => setLocalPath(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter' && localPath.trim() && !started) startUpdate({ source: 'local', path: localPath.trim() }) },
              }),
            ),
            h('p', { className: 'cdx-pc-note' }, '安装走 profile 的 pnpm（与在线更新同一通道），完成后需重启 DSH 生效。'),
          ),
          // 进度与结果
          run && ((run.lines || []).length || run.active) ? h('div', { className: 'cdx-pc-field' },
            h('p', { className: 'cdx-pc-note' }, run.active ? '更新进行中…（pnpm 安装，可能需要几十秒）' : '安装输出：'),
            h('div', { className: 'cdx-pc-log' }, ((run.lines || []).slice(-14).join('\n')) || '正在启动 pnpm…'),
          ) : null,
          run && run.done && run.ok ? h('div', { className: 'cdx-pc-field' },
            h('p', { className: 'cdx-pc-ok' }, '✓ 更新完成：v' + (run.beforeVersion || '?') + ' -> v' + (run.afterVersion || '?') + '，重启 DSH 后生效'),
          ) : null,
          run && run.done && !run.ok ? h('div', { className: 'cdx-pc-field' },
            h('p', { className: 'cdx-pc-err' }, '✗ 更新失败：' + (run.error || '未知错误')),
            run.hint ? h('p', { className: 'cdx-pc-note' }, run.hint) : null,
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }),
              h('button', { type: 'button', className: 'cdx-pc-btn cdx-pc-btn-primary', onClick: () => { if (lastPayloadRef.current) startUpdate(lastPayloadRef.current) } }, '重试'),
            ),
          ) : null,
          // 危险区：卸载插件
          h('div', { className: 'cdx-pc-field' },
            h('div', { className: 'cdx-pc-head' },
              h('span', { className: 'cdx-pc-label' }, '卸载插件'),
              h('button', {
                type: 'button',
                className: 'cdx-pc-btn ' + (uninstConfirm ? 'cdx-pc-btn-primary' : 'cdx-pc-btn-outline'),
                disabled: uninstBusy || !!(uninst && uninst.done && uninst.ok),
                onClick: onUninstallClick,
              }, uninstBusy ? '正在卸载…'
                : (uninst && uninst.done && uninst.ok) ? '已卸载 · 重启 DSH 生效'
                : uninstConfirm ? '确认卸载（再点一次执行）' : '卸载插件…'),
            ),
            h('p', { className: 'cdx-pc-note' }, '从当前 profile 移除 dsh-code-ui（依赖 + bundles 清单 + node_modules）。卸载完成后插件在本进程内仍运行到重启为止——需重启 DSH 彻底生效。'),
            uninst && ((uninst.lines || []).length || uninst.active) ? h('div', { className: 'cdx-pc-log' }, ((uninst.lines || []).slice(-14).join('\n')) || '正在启动…') : null,
            uninst && uninst.done && uninst.ok && uninst.alreadyGone ? h('p', { className: 'cdx-pc-note' }, '当前已是未安装状态（profile 中无此插件）。') : null,
            uninst && uninst.done && uninst.ok && !uninst.alreadyGone ? h('p', { className: 'cdx-pc-ok' },
              '✓ 卸载完成（' + (uninst.cliUsed === 'dsh' ? '官方 CLI' : 'pnpm') + ' 通道' + (uninst.manifestReconciled ? '，清单已按磁盘收尾' : '') + '）。请重启 DSH 彻底生效——重启前插件仍在运行；浏览器端建议 Ctrl+F5。') : null,
            uninst && uninst.done && !uninst.ok ? [
              h('p', { className: 'cdx-pc-err' }, '✗ 卸载失败' + (uninst.code ? '（' + uninst.code + '）' : '') + '：' + (uninst.error || '未知错误')),
              uninst.hint ? h('p', { className: 'cdx-pc-note' }, uninst.hint) : null,
              Array.isArray(uninst.manualSteps) && uninst.manualSteps.length ? h('div', { className: 'cdx-pc-log' }, '手动处理步骤：\n' + uninst.manualSteps.map((s, i) => (i + 1) + '. ' + s).join('\n')) : null,
            ] : null,
          ),
          // 底部信息
          h('div', { className: 'cdx-pc-field' },
            self && self.profileRoot ? h('p', { className: 'cdx-pc-note' }, 'profile：' + self.profileRoot + ' · 检查源：' + (self.updateRegistry || 'https://registry.npmjs.org')) : null,
            h('p', { className: 'cdx-pc-note' }, '接口：Typert Remote /api（dsh-code-ui/*）；编辑器入口：页面顶部 code UI；选中代码右键可复制/备注/翻译/引用给 AI。'),
          ),
        ) : null,
      )
    }
    // 配置卡注册（双路径，按宿主版本各生效一条；slots.inject 对未声明槽静默等待，互不误伤）：
    // 0.1.5：settings.plugin.item（key = dsh-code-ui），嵌套 inject settingsScope，服务缺失则静默（照 dshmarket）；
    // 0.2.x：settingsScope 与 settings.plugin.item 已删除，改走 configForms.whileServed + plugins.bundle.config
    //（keyed 槽，key = 包名；Plugins 页 bundle 详情「配置」区，仅 view:'page'）。whileServed 依赖宿主
    // settings 服务经导出的 Config（volatile 字段）serve 命名空间 dsh-code-ui，0.1.5 无 configForms 服务，自然跳过。
    const cardCtx = ctx
    if (typeof cardCtx.inject === 'function') {
      cardCtx.inject(['settingsScope'], (scoped) => {
        if (!scoped || !scoped.slots) return
        scoped.slots.inject('settings.plugin.item', () => scoped.slots.register({
          name: 'settings.plugin.item',
          key: 'dsh-code-ui',
          label: 'dsh-code-ui',
        }, () => h(PluginConfigCard, null)))
      })
    }
    const configForms = ctx.get('configForms')
    if (configForms && typeof configForms.whileServed === 'function') {
      ctx.effect(() => configForms.whileServed(['dsh-code-ui'], () => {
        return ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-code-ui',
          label: 'dsh-code-ui',
        }, () => h(PluginConfigCard, null)))
      }), 'dsh-code-ui: plugins page config card')
    }
    // --- end original apply body ---// --- end original apply body ---
    }

    exports.apply = __apply;
    exports.name = "dsh-code-ui";
    exports.inject = ["slots", "connection"];
    return module.exports;
  },
});
