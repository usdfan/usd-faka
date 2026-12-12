(function () {
    'use strict';

    function init() {
        const root = document.getElementById('ufk-orders');
        const get = selector => root.querySelector(selector);
        const previous = get('[data-prev]');
        const next = get('[data-next]');
        const form = get('form');
        const status = get('[role=status]');
        let page = 1;
        let search = '';
        let sequence = 0;

        function render(data) {
            const body = get('tbody');
            body.replaceChildren();
            for (const row of data.rows) {
                const tr = body.insertRow();
                const number = tr.insertCell();
                number.textContent = row.order_no;
                const time = document.createElement('time');
                time.textContent = row.created_at;
                number.append(time);
                tr.insertCell().textContent = row.method_name;
                tr.insertCell().textContent = row.amount + ' ' + row.unit;
                const payment = tr.insertCell();
                payment.textContent = ['待支付', '已支付', '已关闭', '已退款'][row.status] || '未创建支付单';
                if (row.status === 1) payment.className = 'ufk-paid';
                tr.insertCell().textContent = row.code || (row.status === 1 ? '等待发码' : '—');
                const email = tr.insertCell();
                email.textContent = row.email || '—';
                if (row.email && row.code) {
                    const tag = document.createElement('small');
                    tag.textContent = { sent: '已发送', failed: '发送失败' }[row.mail_state] || '发送中';
                    email.append(tag);
                }
            }
            page = data.page;
            status.textContent = data.rows.length ? '' : '没有匹配的订单';
            get('footer span').textContent = '第 ' + page + ' 页';
            previous.disabled = page <= 1;
            next.disabled = !data.more;
        }

        async function load(target, query) {
            const id = ++sequence;
            status.textContent = '正在查询…';
            const url = AdminX.apiUrl ? AdminX.apiUrl('Module/Action') : '/admin/api/Module/Action';
            try {
                const response = await LS.request(url, {
                    module: 'usd-faka', action: 'orders', page: String(target), search: query
                }, { api_type: 'full' });
                if (id !== sequence) return;
                if (response?.code !== 1) throw new Error(response?.msg || '查询失败');
                search = query;
                render(response.data);
            } catch (error) {
                if (id === sequence) status.textContent = error.message;
            }
        }

        form.onsubmit = event => {
            event.preventDefault();
            load(1, get('input').value.trim());
        };
        previous.onclick = () => load(page - 1, search);
        next.onclick = () => load(page + 1, search);
        if (Array.isArray(AdminX.currentPageData?.rows)) render(AdminX.currentPageData);
        else load(1, '');
    }

    AdminX.registerModulePage('usd-faka', { init });
}());
