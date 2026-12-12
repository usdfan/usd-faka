import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

globalThis.crypto ??= webcrypto;
globalThis.window = {};
await import('../frontend/module.js');
const { createOrderStore, optionId } = window.UsdFaka;

function fixture() {
    const memory = new Map();
    const storage = { getItem: k => memory.get(k), setItem: (k, v) => memory.set(k, v) };
    let time = 0;
    const open = () => createOrderStore(() => storage, () => time);
    const created = new Map();
    const submissions = [];
    async function request(action, args) {
        if (action === 'history') return JSON.parse(args.tokens).map(t => created.get(t)).filter(Boolean);
        assert.equal(action, 'checkout');
        assert.match(args.token, /^[0-9a-f]{64}$/);
        submissions.push(args);
        const row = {
            phase: 'pending', remaining_seconds: 1800, order_no: 'FK' + submissions.length,
            amount: args.method, pay_url: 'https://example.org/' + submissions.length,
            wants_mail: Boolean(args.email)
        };
        created.set(args.token, row);
        return row;
    }
    return { open, request, submissions, memory, advance: ms => { time += ms; } };
}

test('a reopened page resumes the same payment after a price change, separately per option', async () => {
    const { open, request, submissions, memory } = fixture();
    const alipay = { name: '支付宝', gateway: 'alipay', unit: 'CNY', key: '50.00' };
    const revised = { ...alipay, key: '60.00' };
    const other = { name: '稳定币', gateway: 'epay', unit: 'USDC', key: '8.88' };
    const buy = (m, email) => open().purchase(optionId(m, [m, other]), request, { method: m.key, email });
    const first = await buy(alipay, 'first@example.org');
    const second = await buy(revised, 'other@example.org');
    const stable = await buy(other);
    const last = await buy(revised);
    assert.equal(submissions.length, 2);
    assert.equal(submissions[0].email, 'first@example.org');
    assert.equal(second.reused, true);
    assert.equal(last.token, first.token);
    assert.deepEqual(last.row, first.row);
    assert.notEqual(stable.token, first.token);
    assert.doesNotMatch([...memory.values()].join(''), /example\.org/);
    assert.notEqual(optionId(alipay, [alipay, revised]), optionId(revised, [alipay, revised]));
});

test('pending orders outlive the ten recent receipts and are removed at the deadline', async () => {
    const { open, request, advance, submissions } = fixture();
    const store = open();
    const first = await store.purchase('0', request, {});
    advance(1000);
    for (let i = 1; i <= 10; i++) await store.purchase(String(i), request, {});
    assert.equal(open().recent().length, 10);
    assert.ok(!open().recent().includes(first.token));
    assert.equal(open().pending().length, 11);
    assert.equal(open().lookup('0'), first.token);
    advance(1799000);
    assert.equal(open().pending().length, 10);
    assert.equal(open().lookup('0'), undefined);
    assert.notEqual((await open().purchase('0', request, {})).token, first.token);
    assert.equal(submissions.length, 12);
});

test('a settled, expired, cancelled, failed or refunded order releases only its own option', async () => {
    for (const phase of ['paid', 'expired', 'cancelled', 'failed', 'refunded']) {
        const { open, request } = fixture();
        const first = await open().purchase('1', request, {});
        const other = await open().purchase('2', request, {});
        open().track(first.token, { phase });
        assert.equal(open().lookup('1'), undefined);
        assert.equal(open().lookup('2'), other.token);
        assert.ok(open().recent().includes(first.token));
    }
});

test('losing the checkout response does not create a second order', async () => {
    const { open, request, submissions } = fixture();
    await assert.rejects(open().purchase('1', async (...args) => {
        await request(...args);
        throw Error('lost response');
    }, {}), /lost response/);
    const result = await open().purchase('1', request, {});
    assert.equal(result.token, submissions[0].token);
    assert.equal(submissions.length, 1);
    assert.deepEqual(open().recent(), [result.token]);
});

test('retry an interrupted submission with the same token, discard an explicit refusal', async () => {
    const { open, request } = fixture();
    let original;
    await assert.rejects(open().purchase('1', async (_, args) => {
        original = args.token;
        throw Error('offline');
    }, {}), /offline/);
    assert.equal((await open().purchase('1', request, {})).token, original);
    await assert.rejects(open().purchase('2', async () => {
        throw Object.assign(Error('declined'), { declined: true });
    }, {}), /declined/);
    assert.equal(open().lookup('2'), undefined);
});

test('blocked storage keeps the receipt in memory while the tab is open', async () => {
    const { request } = fixture();
    const store = createOrderStore(() => { throw Error('blocked'); });
    const first = await store.purchase('1', request, {});
    assert.equal((await store.purchase('1', request, {})).token, first.token);
    assert.equal(store.persistent(), false);
});
