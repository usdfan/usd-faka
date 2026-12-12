(function () {
    'use strict';

    const resumeKey = 'usd-faka.checkout.v1';
    const recentKey = 'usd-faka.receipts.v1';
    const pendingKey = 'usd-faka.active.v1';
    const validToken = token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);

    function createToken() {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }

    // Changing the price doesn't replace an existing checkout. Two otherwise identical
    // options with different prices still need independent checkouts.
    function optionId(option, methods) {
        const key = item => JSON.stringify([item.gateway, item.subtype || '', item.name, item.unit]);
        const id = key(option);
        return methods.filter(item => key(item) === id).length > 1 ? option.key : id;
    }

    // Store capabilities only. The server keeps the original email, price and payment URL.
    function createOrderStore(storage, now = Date.now) {
        const fallback = new Map();
        let available = true;

        function read(key) {
            let raw = fallback.get(key);
            try { if (available) raw = storage().getItem(key); } catch { available = false; }
            try {
                const list = JSON.parse(raw);
                if (Array.isArray(list)) return list;
            } catch { /* Discard unreadable browser data. */ }
            return [];
        }

        function save(key, list) {
            const raw = JSON.stringify(list);
            fallback.set(key, raw);
            try { if (available) storage().setItem(key, raw); } catch { available = false; }
        }

        function pending() {
            const list = read(pendingKey);
            const valid = list.filter(entry => validToken(entry?.token) && typeof entry.id === 'string'
                && Number.isFinite(entry.until) && entry.until > now());
            if (valid.length !== list.length) save(pendingKey, valid);
            return valid;
        }

        function recent() {
            return read(recentKey).filter(validToken).slice(0, 10);
        }

        function remember(token) {
            save(recentKey, [token, ...recent().filter(t => t !== token)].slice(0, 10));
        }

        function remove(token) {
            const list = pending();
            if (list.some(item => item.token === token)) save(pendingKey, list.filter(item => item.token !== token));
        }

        function reserve(id, token, seconds) {
            const until = now() + seconds * 1000;
            const rest = pending().filter(item => item.id !== id && item.token !== token);
            save(pendingKey, [...rest, { id, token, until }]);
        }

        function track(token, row, id) {
            const entry = pending().find(item => item.token === token);
            if (row.phase !== 'pending' && row.phase !== 'creating') {
                if (entry && row.phase === 'paid' && !recent().includes(token)) remember(token);
                remove(token);
            } else if ((entry || id) && row.remaining_seconds > 0) {
                reserve(id || entry.id, token, row.remaining_seconds);
            }
        }

        function lookup(id) {
            return pending().find(item => item.id === id)?.token;
        }

        async function purchase(id, request, params) {
            const saved = lookup(id);
            const token = saved || createToken();
            if (saved) {
                const rows = await request('history', { tokens: JSON.stringify([token]) });
                if (rows.length) {
                    track(token, rows[0], id);
                    if (!recent().includes(token)) remember(token);
                    return { token, row: rows[0], reused: true };
                }
            }
            // Persist before sending so losing the response or reloading cannot issue
            // a second payment request for a single click. Retry with the same receipt.
            reserve(id, token, 1800);
            let row;
            try {
                row = await request('checkout', { ...params, token });
            } catch (error) {
                if (error.declined) remove(token);
                throw error;
            }
            remember(token);
            track(token, row, id);
            return { token, row, reused: Boolean(saved) };
        }

        return { lookup, recent, pending, track, purchase, remove, persistent: () => available };
    }

    function methodText(value) {
        return value.replace(/\b(?:usdt|usdc)(?:\s*(?:\/|或|、|\+)\s*(?:usdt|usdc))*\b/gi, '稳定币');
    }

    function price(row) {
        const amount = node('span', 'ufk-money', row.amount);
        amount.dataset.symbol = row.symbol;
        amount.setAttribute('aria-label', row.symbol + row.amount);
        return amount;
    }

    const labels = {
        creating: '正在确认订单', pending: '等待付款', paid: '已付款，正在生成邀请码',
        expired: '订单已过期', cancelled: '订单已取消', refunded: '已退款', failed: '收银台创建失败',
        delivered: '邀请码已生成'
    };

    function phase(row) {
        if (row.status === 3) return 'refunded';
        if (row.code) return 'delivered';
        return row.phase || ['pending', 'paid', 'cancelled'][row.status] || 'creating';
    }

    function waiting(value) {
        return value === 'pending' || value === 'creating';
    }

    function clockText(seconds) {
        return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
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
        const store = createOrderStore(() => localStorage);
        let screen = 'buy';
        let current = '';
        let fromHistory = false;
        let active = true;
        let timer, tick, returnTimer, pendingTimer;
        let generation = 0;
        let checking = false;
        let submitting = false;
        let methods = [];
        let expires = 0;
        let lastOrder = null;

        async function request(action, params = {}) {
            const result = await env.request(action, params);
            if (result?.code !== 1) {
                const error = new Error(result?.msg || '请求失败，请稍后重试');
                error.declined = result?.code === 0;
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

        function stop() {
            clearTimeout(timer);
            clearTimeout(returnTimer);
            clearTimeout(pendingTimer);
            clearInterval(tick);
        }

        function show(next) {
            stop();
            generation++;
            checking = false;
            screen = next;
            message();
            for (const id of ['buy', 'detail', 'list']) get('[data-' + id + ']').hidden = next !== id;
            get('h1').textContent = { buy: '购买邀请码', list: '订单历史', detail: '订单详情' }[next];
            get('[data-history]').hidden = next !== 'buy';
            get('[data-back]').hidden = next === 'buy';
            if (next !== 'detail') {
                current = '';
                lastOrder = null;
                expires = 0;
                get('[data-pay]').replaceChildren();
                get('code').textContent = '';
                try { sessionStorage.removeItem(resumeKey); } catch {}
            }
            if (next === 'buy') updateButton();
            if (env.mobile) root.scrollTop = 0;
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
                copy.append(node('strong', '', methodText(item.name)));
                if (item.description) copy.append(node('small', '', methodText(item.description)));
                const total = price(item);
                total.classList.add('ufk-price');
                label.append(icon(item), copy, total, radio);
                list.append(label);
            });
            if (!methods.length) list.append(node('p', 'ufk-empty', '暂时没有可用的支付方式'));
            updateButton();
        }

        function selected() {
            return methods[get('input[name="method"]:checked')?.value];
        }

        function updateButton() {
            clearTimeout(pendingTimer);
            const button = get('[type="submit"]');
            const method = selected();
            const saved = method && store.pending().find(o => o.id === optionId(method, methods));
            button.disabled = !method || submitting;
            button.textContent = submitting ? '正在确认订单…' : !method ? '暂不可购买'
                : saved ? '继续原订单' : '立即支付';
            if (!submitting && method && !saved) button.append(price(method));
            get('[data-email]').hidden = !!saved;
            get('[data-resume]').hidden = !saved;
            get('fieldset').disabled = submitting;
            get('[name="email"]').disabled = submitting || !!saved || !method;
            get('[data-history]').disabled = submitting;
            if (saved && screen === 'buy' && active) {
                pendingTimer = setTimeout(updateButton, Math.max(1, saved.until - Date.now() + 5));
            }
        }

        async function checkout(e) {
            e.preventDefault();
            const method = selected();
            if (submitting || !method || screen !== 'buy') return;
            const id = optionId(method, methods);
            const email = get('[name="email"]');
            // A previously displayed "continue" button must not charge the new price on expiry.
            if (!get('[data-resume]').hidden && !store.lookup(id)) {
                updateButton();
                message('原订单已过期，请确认当前价格后重新下单。');
                return;
            }
            submitting = true;
            updateButton();
            message();
            try {
                const { row, token } = await store.purchase(id, request, {
                    method: method.key, email: email.value.trim(), mobile: env.mobile ? '1' : '0'
                });
                if (events.signal.aborted) return;
                email.value = '';
                openOrder(row, token, false);
            } catch (error) {
                if (!events.signal.aborted) message(error.message || '下单失败，请重试');
            } finally {
                submitting = false;
                if (!events.signal.aborted) updateButton();
            }
        }

        async function paymentGuide(row, version) {
            const box = get('[data-pay]');
            function linkTo(href, title) {
                const link = node('a', 'ufk-primary', title);
                link.href = href;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                return link;
            }
            if (row.kind === 'redirect') {
                const href = safeUrl(row.pay_url);
                if (!href) throw new Error('收银台地址无效');
                box.append(linkTo(href, '前往收银台'), node('p', 'ufk-note', '付款后返回本页，系统会自动确认到账。'));
                return;
            }
            if (row.kind !== 'qrcode') return;
            const wait = node('div', 'ufk-qr ufk-skeleton');
            wait.setAttribute('aria-label', '正在生成付款二维码');
            box.append(wait);
            if (env.mobile && row.gateway === 'alipay' && /^https?:\/\//i.test(row.pay_url)) {
                const href = safeUrl(row.pay_url);
                if (href && /(^|\.)alipay\.com$/i.test(new URL(href).hostname)) {
                    box.append(linkTo(href, '使用支付宝支付'));
                }
            }
            box.append(node('p', 'ufk-note', '请使用' + methodText(row.method_name) + '扫码付款'));
            const { default: qrcode } = await import(new URL(asset('vendor/qrcode.js'), location.href).href);
            if (version !== generation || events.signal.aborted || box.dataset.url !== row.pay_url) return;
            const qr = qrcode(0, 'M');
            qr.addData(row.pay_url);
            qr.make();
            const img = node('img', 'ufk-qr');
            img.alt = '本单付款二维码';
            img.src = qr.createDataURL(6);
            await img.decode();
            wait.replaceWith(img);
        }

        function renderOrder(row) {
            const state = phase(row);
            const pending = waiting(state);
            const ended = state === 'expired' || state === 'cancelled';
            store.track(current, row);
            lastOrder = row;
            const badge = get('.ufk-state');
            badge.dataset.status = state;
            get('[data-status]').textContent = labels[state];
            get('[data-method]').textContent = methodText(row.method_name);
            get('[data-amount]').replaceChildren(price(row));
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
            get('[data-refresh]').hidden = !pending && state !== 'paid';
            get('[data-back]').hidden = pending || ended;
            get('[data-finish]').hidden = state !== 'delivered';
            get('[data-result]').hidden = !ended;
            get('[data-result]').textContent = ended ? '即将返回购买页，请重新下单。' : '';
            if (ended) {
                clearTimeout(returnTimer);
                returnTimer = setTimeout(() => show('buy'), 2000);
            }
            const pay = get('[data-pay]');
            const url = pending ? row.pay_url || '' : '';
            if (pay.dataset.url !== url) {
                pay.replaceChildren();
                pay.dataset.url = url;
                const version = generation;
                if (url) paymentGuide(row, version).catch(() => {
                    if (version !== generation || pay.dataset.url !== url) return;
                    pay.querySelector('.ufk-skeleton')?.remove();
                    pay.dataset.url = '';
                    message('无法显示付款信息，请刷新付款状态。');
                });
            }
            clearInterval(tick);
            get('[data-countdown]').hidden = !pending;
            if (pending) {
                expires = Date.now() + row.remaining_seconds * 1000;
                countdown();
                if (active && expires > Date.now()) tick = setInterval(countdown, 1000);
            }
            if (!store.persistent() && pending) message('浏览器无法保存订单记录，请保留本页直到取码。');
        }

        function countdown() {
            if (!lastOrder || !waiting(phase(lastOrder))) return;
            const remaining = Math.ceil((expires - Date.now()) / 1000);
            if (remaining > 0) {
                get('[data-countdown] b').textContent = clockText(remaining);
                return;
            }
            clearTimeout(timer);
            clearInterval(tick);
            // Drop the QR even in a background tab. Check once for a payment made
            // while the buyer was away before leaving the order detail.
            get('[data-pay]').replaceChildren();
            get('[data-pay]').dataset.url = '';
            get('[data-countdown] b').textContent = '00:00';
            if (!active || document.hidden) return;
            refresh();
            renderOrder({ ...lastOrder, phase: 'expired', pay_url: null });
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
                if (phase(lastOrder) === 'expired' && waiting(phase(order))) return;
                clearTimeout(returnTimer);
                message();
                renderOrder(order);
            } catch {
                if (version === generation && !button.hidden) message('暂时无法确认付款，正在重试。请勿重复付款。');
            } finally {
                if (version === generation) {
                    checking = false;
                    button.disabled = false;
                    schedule(3000);
                }
            }
        }

        function openOrder(row, token, history) {
            show('detail');
            fromHistory = history;
            current = token;
            try { sessionStorage.setItem(resumeKey, token); } catch {}
            get('[data-refresh]').disabled = false;
            get('[data-pay]').dataset.url = '';
            renderOrder(row);
            schedule(0);
        }

        async function history() {
            show('list');
            const version = generation;
            const list = get('[data-list]');
            list.replaceChildren(node('p', 'ufk-note', '正在查询…'));
            const tokens = store.recent();
            try {
                const rows = tokens.length ? await request('history', { tokens: JSON.stringify(tokens) }) : [];
                if (version !== generation) return;
                list.replaceChildren();
                if (!rows.length) list.append(node('p', 'ufk-empty', '这个浏览器还没有购码记录'));
                for (const row of rows) {
                    const token = tokens[row.receipt_index];
                    store.track(token, row);
                    const btn = node('button', 'ufk-row');
                    btn.type = 'button';
                    const top = node('span');
                    const total = node('strong');
                    total.append(price(row));
                    top.append(node('strong', '', methodText(row.method_name)), total);
                    const sub = node('span');
                    const status = node('span', 'ufk-state', labels[phase(row)]);
                    status.dataset.status = phase(row);
                    sub.append(node('time', '', row.created_at), status);
                    btn.append(top, sub);
                    btn.onclick = () => openOrder(row, token, true);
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
            stop();
        }

        function resume() {
            active = true;
            if (screen === 'detail') {
                if (['cancelled', 'expired'].includes(phase(lastOrder))) return show('buy');
                if (waiting(phase(lastOrder))) {
                    clearInterval(tick);
                    countdown();
                    if (expires > Date.now()) tick = setInterval(countdown, 1000);
                }
                refresh();
            } else if (screen === 'list') history();
            else if (get('form')) updateButton();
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
                if (get('[data-back]').hidden) return;
                if (screen === 'detail' && fromHistory) history();
                else show('buy');
            });
            listen(get('[data-finish]'), 'click', () => show('buy'));
            listen(get('[data-copy]'), 'click', copyCode);
            listen(get('[data-refresh]'), 'click', refresh);
            listen(document, 'visibilitychange', () => {
                if (document.hidden || !active) return;
                if (screen === 'detail') {
                    countdown();
                    refresh();
                } else if (screen === 'buy') updateButton();
            });
            let saved;
            try { saved = sessionStorage.getItem(resumeKey); } catch {}
            const version = generation;
            const resumeOrder = validToken(saved) && (store.recent().includes(saved)
                || store.pending().some(order => order.token === saved));
            const [catalog, previous] = await Promise.allSettled([
                request('catalog'), resumeOrder ? request('status', { token: saved }) : null
            ]);
            if (events.signal.aborted) return;
            methods = catalog.value?.methods || [];
            renderMethods();
            if (version !== generation) return;
            if (previous.value) openOrder(previous.value, saved, false);
            else if (previous.status === 'rejected') message('恢复订单失败，请在订单历史中查看。');
            else if (catalog.status === 'rejected') message('暂时无法加载支付方式，请刷新重试。');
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

    window.UsdFaka = { mount, createOrderStore, optionId };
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
