LS.page.registerModule({
    css: 'module.css',
    init: async function (page) {
        const asset = this.__moduleCdnUrl.replace(/\/$/, '') + '/';
        const version = encodeURIComponent(this.__moduleVersion || '0');
        await LS.utils.loadJS(asset + 'module.js?v=' + version);
        page.usdFaka = window.UsdFaka.mount(page.el, {
            asset, version, mobile: true,
            request: (action, params) => this.api(action, params)
        });
        await page.usdFaka.ready;
    },
    onShow: function (page) { page.usdFaka?.resume(); },
    onHide: function (page) { page.usdFaka?.pause(); },
    onDestroy: function (page) {
        page.usdFaka?.destroy();
        page.usdFaka = null;
    }
});
