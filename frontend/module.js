(function () {
    'use strict';

    const receiptsKey = 'usd-faka.receipts.v1';
    const activeKey = 'usd-faka.checkout.v1';

    function receipts() {
        try {
            const items = JSON.parse(localStorage.getItem(receiptsKey));
            return Array.isArray(items) ? items.filter(t => /^[a-f0-9]{64}$/.test(t)).slice(0, 10) : [];
        } catch {
            return [];
        }
    }

    function remember(token) {
        const saved = [token, ...receipts().filter(t => t !== token)].slice(0, 10);
        localStorage.setItem(receiptsKey, JSON.stringify(saved));
    }

    function createToken() {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }

    function price(row) {
        // Some themes replace currency symbols with the site's default symbol.
        return row.amount + ' ' + row.unit;
    }

    function state(row) {
        if (row.status === 3) return '已退款';
        if (row.status === 2) return '订单已关闭';
        if (row.code) return '支付成功，邀请码已生成';
        if (row.status === 1) return '已付款，正在生成邀请码';
        if (row.kind === 'failed') return '未能创建收银台';
        return row.pay_url ? '等待付款' : '正在确认订单';
    }

    function node(tag, className, content) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (content !== undefined) el.textContent = content;
        return el;
    }

    function safeUrl(value) {
        try {
            const url = new URL(value, location.origin);
            if (['http:', 'https:'].includes(url.protocol)) return url.href;
        } catch { /* The option has no valid URL. */ }
        return '';
    }

    function icon(method) {
        const container = node('span', 'ufk-icon');
        container.setAttribute('aria-hidden', 'true');
        const raw = method.icon || '';
        const image = raw.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i);
        const src = image ? image[1] : raw;
        if (/^(https?:\/\/|\/)/.test(src) && safeUrl(src)) {
            const img = node('img');
            img.src = safeUrl(src);
            img.alt = '';
            container.append(img);
        } else {
            const classes = raw.match(/\bclass\s*=\s*["']([^"']+)["']/i)?.[1] || raw;
            const valid = classes.split(/\s+/).filter(name => /^(iconfont|remix-icon|(?:ri|icon)-[\w-]+)$/.test(name));
            const fallback = { alipay: 'ri-alipay-fill', alipay_page: 'ri-alipay-fill', wechat: 'ri-wechat-pay-fill' };
            container.append(node('i', valid.join(' ') || fallback[method.gateway] || 'ri-bank-card-line'));
        }
        if (/^#[0-9a-f]{3,8}$/i.test(method.color)) container.style.color = method.color;
        return container;
    }

    function mount(root, env) {
        root.classList.add('ufk-page');
        root.classList.toggle('ufk-mobile', env.mobile);
        const get = selector => root.querySelector(selector);
        const asset = path => env.asset + path + '?v=' + env.version;
        const events = new AbortController();
        const listen = (target, name, fn) => target.addEventListener(name, fn, { signal: events.signal });
        let screen = 'buy';
        let current = '';
        let fromHistory = false;
        let active = true;
        let timer;
        let generation = 0;
        let checking = false;
        let methods = [];
        let retry = null;

        async function request(action, params = {}) {
            const result = await env.request(action, params);
            if (result?.code !== 1) {
                const error = new Error(result?.msg || '请求失败，请稍后重试');
                error.declined = Boolean(result);
                throw error;
            }
            return result.data;
        }

        function message(value = '') {
            const el = get('.ufk-error');
            if (!el) return;
            el.textContent = value;
            el.hidden = !value;
        }

        function show(next) {
            clearTimeout(timer);
            generation++;
            checking = false;
            screen = next;
            message();
            for (const id of ['buy', 'detail', 'list']) {
                get('[data-' + id + ']').hidden = next !== id;
            }
            get('h1').textContent = { buy: '购买邀请码', list: '订单历史', detail: '订单详情' }[next];
            get('[data-history]').hidden = next !== 'buy';
            get('[data-back]').hidden = next === 'buy';
            if (next !== 'detail') {
                current = '';
                get('[data-pay]').replaceChildren();
                get('code').textContent = '';
                try { sessionStorage.removeItem(activeKey); } catch {}
            }
        }

        function renderMethods() {
            const list = get('[data-methods]');
            list.replaceChildren();
            methods.forEach((item, index) => {
                const label = node('label', 'ufk-method');
                const radio = node('input');
                radio.type = 'radio';
                radio.name = 'method';
                radio.value = String(index);
                radio.checked = index === 0;
                const copy = node('span', 'ufk-method-name');
                copy.append(node('strong', '', item.name));
                if (item.description) copy.append(node('small', '', item.description));
                label.append(icon(item), copy, node('span', 'ufk-price', price(item)), radio);
                list.append(label);
            });
            if (!methods.length) list.append(node('p', 'ufk-empty', '暂时没有可用的支付方式'));
            updateButton();
        }

        function selected() {
            return methods[get('input[name="method"]:checked')?.value];
        }

        function updateButton() {
            const button = get('[type="submit"]');
            const method = selected();
            button.disabled = !method;
            button.textContent = method ? '立即支付 ' + price(method) : '暂不可购买';
        }

        async function checkout(e) {
            e.preventDefault();
            const button = get('[type="submit"]');
            if (button.disabled || !selected()) return;
            const method = selected().key;
            const email = get('[name="email"]').value.trim();
            if (!retry || retry.method !== method || retry.email !== email) {
                retry = { token: createToken(), email, method, mobile: env.mobile ? '1' : '0' };
            }
            button.disabled = true;
            button.textContent = '正在创建订单…';
            get('fieldset').disabled = true;
            get('[name="email"]').disabled = true;
            get('[data-history]').disabled = true;
            message();
            try {
                const order = await request('checkout', retry);
                const token = retry.token;
                retry = null;
                let stored = true;
                try { remember(token); } catch { stored = false; }
                if (events.signal.aborted) return;
                get('[name="email"]').value = '';
                openOrder(order, token, false);
                if (!stored) message('浏览器无法保存订单记录，请保留本页直到取码。');
            } catch (error) {
                if (error.declined) retry = null;
                message(error.message || '下单失败，请重试');
            } finally {
                if (!events.signal.aborted) {
                    get('fieldset').disabled = false;
                    get('[name="email"]').disabled = false;
                    get('[data-history]').disabled = false;
                    updateButton();
                }
            }
        }

        async function paymentGuide(row, version) {
            const box = get('[data-pay]');
            if (row.kind === 'redirect') {
                const href = safeUrl(row.pay_url);
                if (!href) throw new Error('收银台地址无效');
                const link = node('a', 'ufk-primary', '前往收银台');
                link.href = href;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                box.append(link, node('p', 'ufk-note', '付款后返回本页，系统会自动确认到账。'));
                return;
            }
            if (row.kind === 'qrcode') {
                const { default: qrcode } = await import(new URL(asset('vendor/qrcode.js'), location.href).href);
                if (version !== generation || events.signal.aborted || box.dataset.url !== row.pay_url) return;
                const qr = qrcode(0, 'M');
                qr.addData(row.pay_url);
                qr.make();
                const img = node('img', 'ufk-qr');
                img.alt = '本单付款二维码';
                img.src = qr.createDataURL(6);
                box.append(img, node('p', 'ufk-note', '请使用' + row.method_name + '扫码付款'));
            }
        }

        function renderOrder(row) {
            get('[data-method]').textContent = row.method_name;
            get('[data-amount]').textContent = price(row);
            get('[data-status]').textContent = state(row);
            get('[data-number]').textContent = row.order_no;
            get('[data-time]').textContent = row.created_at;
            get('[data-delivery]').hidden = !row.code;
            get('code').textContent = row.code || '';
            get('[data-copy]').textContent = '复制';
            const mailed = {
                sent: '已发送到收码邮箱。',
                failed: '邮件暂时发送失败，请复制保存邀请码。'
            }[row.mail_state] || '请先复制保存，邮件正在发送。';
            get('[data-mail]').textContent = row.wants_mail ? mailed : '请复制邀请码，在论坛注册时填写。';
            const done = Boolean(row.code) || [2, 3].includes(row.status) || row.kind === 'failed';
            get('[data-refresh]').hidden = done;
            const pay = get('[data-pay]');
            const url = !done && row.status === 0 ? row.pay_url || '' : '';
            if (pay.dataset.url !== url) {
                pay.replaceChildren();
                pay.dataset.url = url;
                const version = generation;
                if (url) paymentGuide(row, version).catch(() => {
                    if (version !== generation || pay.dataset.url !== url) return;
                    pay.dataset.url = '';
                    message('无法显示付款信息，请刷新付款状态。');
                });
            }
        }

        function schedule(delay) {
            clearTimeout(timer);
            if (active && !document.hidden && screen === 'detail' && !get('[data-refresh]').hidden) {
                timer = setTimeout(refresh, delay);
            }
        }

        async function refresh() {
            if (!active || document.hidden || checking || !current || get('[data-refresh]').hidden) return;
            const version = generation;
            checking = true;
            const button = get('[data-refresh]');
            button.disabled = true;
            try {
                const order = await request('status', { token: current });
                if (version !== generation) return;
                message();
                renderOrder(order);
            } catch {
                if (version === generation) message('暂时无法确认付款，正在重试。请勿重复付款。');
            } finally {
                if (version === generation) {
                    checking = false;
                    button.disabled = false;
                    schedule(5000);
                }
            }
        }

        function openOrder(row, token, history) {
            show('detail');
            fromHistory = history;
            current = token;
            try { sessionStorage.setItem(activeKey, token); } catch {}
            get('[data-refresh]').disabled = false;
            get('[data-pay]').dataset.url = '';
            renderOrder(row);
            schedule(history ? 0 : 2800);
        }

        async function history() {
            show('list');
            const version = generation;
            const list = get('[data-list]');
            list.replaceChildren(node('p', 'ufk-note', '正在查询…'));
            const tokens = receipts();
            try {
                const rows = tokens.length ? await request('history', { tokens: JSON.stringify(tokens) }) : [];
                if (version !== generation) return;
                list.replaceChildren();
                if (!rows.length) list.append(node('p', 'ufk-empty', '这个浏览器还没有购码记录'));
                for (const row of rows) {
                    const btn = node('button', 'ufk-row');
                    btn.type = 'button';
                    const top = node('span');
                    top.append(node('strong', '', row.method_name), node('strong', '', price(row)));
                    const sub = node('span');
                    sub.append(node('time', '', row.created_at), node('span', 'ufk-state', state(row)));
                    btn.append(top, sub);
                    btn.onclick = () => openOrder(row, tokens[row.receipt_index], true);
                    list.append(btn);
                }
            } catch (error) {
                if (version !== generation) return;
                list.replaceChildren();
                message(error.message);
            }
        }

        async function copyCode() {
            const code = get('code');
            try {
                await navigator.clipboard.writeText(code.textContent);
                get('[data-copy]').textContent = '已复制';
            } catch {
                window.getSelection().selectAllChildren(code);
                message('邀请码已选中，请手动复制。');
            }
        }

        function pause() {
            active = false;
            clearTimeout(timer);
        }

        function resume() {
            active = true;
            if (screen === 'detail') refresh();
            if (screen === 'list') history();
        }

        async function init() {
            const html = await LS.tpl(asset('view.html'), {});
            if (events.signal.aborted) return;
            if (!html) throw new Error('购码页面加载失败，请刷新重试');
            root.innerHTML = html;
            listen(get('form'), 'submit', checkout);
            listen(get('fieldset'), 'change', updateButton);
            listen(get('[data-history]'), 'click', history);
            listen(get('[data-back]'), 'click', () => {
                if (screen === 'detail' && fromHistory) history();
                else show('buy');
            });
            listen(get('[data-copy]'), 'click', copyCode);
            listen(get('[data-refresh]'), 'click', refresh);
            listen(document, 'visibilitychange', () => {
                if (!document.hidden && active && screen === 'detail') refresh();
            });
            let saved;
            try { saved = sessionStorage.getItem(activeKey); } catch {}
            const version = generation;
            const catalog = request('catalog').then(data => {
                methods = data.methods;
                renderMethods();
            }).catch(() => {
                updateButton();
                if (screen === 'buy') message('暂时无法加载支付方式，请刷新重试。');
            });
            if (saved && receipts().includes(saved)) {
                try {
                    const order = await request('status', { token: saved });
                    if (version === generation) openOrder(order, saved, false);
                } catch { /* Orders can also be opened from history. */ }
            }
            await catalog;
        }

        return {
            ready: init().catch(error => { if (!events.signal.aborted) root.textContent = error.message; }),
            pause, resume,
            destroy() {
                pause();
                generation++;
                events.abort();
            }
        };
    }

    window.UsdFaka = { mount };
    const mod = window.module;
    if (mod?.id === 'usd-faka' && mod.action_base) {
        LS.header();
        const stylesheet = node('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = mod.asset_base + 'module.css?v=' + encodeURIComponent(mod.version);
        document.head.append(stylesheet);
        const root = node('div', 'ls-page-content');
        document.body.append(root);
        const app = mount(root, {
            mobile: false,
            asset: mod.asset_base,
            version: encodeURIComponent(mod.version),
            request: (action, data) => LS.request(mod.action_base + action, data, { api_type: 'full' })
        });
        app.ready.finally(() => LS.footer());
    }
}());
