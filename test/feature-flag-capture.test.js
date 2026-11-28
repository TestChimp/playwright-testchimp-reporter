/**
 * Unit tests for feature flag evaluation capture (plans/feature-flag-coverage.md, Task 4).
 * Capture must never change test outcomes (P0): every path here checks that the app and the test
 * still see the original behavior, and that nothing leaks between tests.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const capture = () => require('../dist/feature-flags/capture');

beforeEach(() => {
  delete process.env.TESTCHIMP_DISABLE_FLAG_CAPTURE;
  capture().setActiveFlagRecorder(null);
});

afterEach(() => {
  delete process.env.TESTCHIMP_DISABLE_FLAG_CAPTURE;
  capture().setActiveFlagRecorder(null);
});

/** Fake browser context: records what attachFlagCapture wires, and lets the test fire the binding and response events. */
function fakeContext() {
  const ctx = {
    bindings: new Map(),
    initScripts: [],
    listeners: {},
    routeCalls: 0,
    exposeBindingCalls: 0,
    addInitScriptCalls: 0,
    async exposeBinding(name, fn) {
      ctx.exposeBindingCalls += 1;
      ctx.bindings.set(name, fn);
    },
    async addInitScript(arg) {
      ctx.addInitScriptCalls += 1;
      ctx.initScripts.push(arg.content);
    },
    on(event, fn) {
      (ctx.listeners[event] = ctx.listeners[event] || []).push(fn);
    },
    route() {
      ctx.routeCalls += 1;
    },
    unroute() {},
  };
  return ctx;
}

/** Fake Playwright Route: fulfill records its arguments and returns a marker value. */
function fakeRoute(url, postJson) {
  const calls = [];
  const route = {
    calls,
    request() {
      return {
        url: () => url,
        postDataJSON: () => {
          if (postJson === undefined) throw new Error('no body');
          return postJson;
        },
      };
    },
    fulfill(options) {
      calls.push(options);
      return 'fulfilled';
    },
  };
  return route;
}

/** Run the real init script in a vm sandbox that stands in for a page. Returns the sandbox global. */
function runPageInitScript(script, binding) {
  const sandbox = {
    __testchimpFlagBatch: binding,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  return sandbox;
}

test('isFlagCaptureEnabled is on by default and TESTCHIMP_DISABLE_FLAG_CAPTURE=1 turns it off', () => {
  const { isFlagCaptureEnabled } = capture();
  assert.equal(isFlagCaptureEnabled(), true);
  process.env.TESTCHIMP_DISABLE_FLAG_CAPTURE = '1';
  assert.equal(isFlagCaptureEnabled(), false);
});

test('encode and decode round-trip the header contract, with the 4096-byte cap enforced', () => {
  const { encodeFlagHeader, decodeFlagHeader } = capture();
  const entries = [
    { flagKey: 'new-checkout', variantKey: 'true', providerId: 'launchdarkly' },
    { flagKey: 'ab-price', variantKey: 'control', providerId: 'posthog' },
  ];
  const { value, truncated } = encodeFlagHeader(entries);
  assert.ok(value.startsWith('v1.'));
  assert.equal(truncated, false);
  assert.deepEqual(decodeFlagHeader(value), entries);

  const many = Array.from({ length: 400 }, (_, i) => ({
    flagKey: `flag-with-a-long-name-${i}`,
    variantKey: 'variant-value-that-is-long',
    providerId: 'posthog',
  }));
  const capped = encodeFlagHeader(many);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.value, 'utf8') <= 4096);
  assert.ok(decodeFlagHeader(capped.value).length < many.length);
});

test('malformed headers decode to null and are ignored, never recorded', () => {
  const { decodeFlagHeader, FlagEvaluationRecorder } = capture();
  assert.equal(decodeFlagHeader(null), null);
  assert.equal(decodeFlagHeader('nope'), null);
  assert.equal(decodeFlagHeader('v1.@@@'), null);
  assert.equal(decodeFlagHeader(`v1.${Buffer.from('{}').toString('base64url')}`), null);

  const recorder = new FlagEvaluationRecorder(true, 0);
  assert.equal(recorder.recordBackendHeader('v1.@@@'), false);
  assert.deepEqual(recorder.snapshot(), []);
});

test('response echo header is recorded as BACKEND evaluations', async () => {
  const { encodeFlagHeader, trackResponseHeader, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const { value } = encodeFlagHeader([{ flagKey: 'new-checkout', variantKey: 'true', providerId: 'launchdarkly' }]);
  trackResponseHeader(recorder, {
    headerValue: async (name) => (name === 'x-testchimp-flags' ? value : null),
  });
  await recorder.drain(1000);
  const [entry] = recorder.snapshot();
  assert.equal(entry.flagKey, 'new-checkout');
  assert.equal(entry.variantKey, 'true');
  assert.equal(entry.source, 'BACKEND');
  assert.equal(entry.providerId, 'launchdarkly');
  assert.equal(entry.count, 1);
});

test('headers() is read first, so a browser response never pays for headerValue (CDP round trip)', async () => {
  const { encodeFlagHeader, trackResponseHeader, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const { value } = encodeFlagHeader([{ flagKey: 'pref-flag', variantKey: 'on', providerId: 'posthog' }]);
  let headerValueCalls = 0;
  trackResponseHeader(recorder, {
    headers: () => ({}),
    headerValue: async () => {
      headerValueCalls += 1;
      return value;
    },
  });
  await recorder.drain(1000);
  assert.equal(headerValueCalls, 0);
  assert.deepEqual(recorder.snapshot(), [], 'no header in headers() means nothing recorded');

  trackResponseHeader(recorder, { headers: () => ({ 'x-testchimp-flags': value }), headerValue: async () => null });
  await recorder.drain(1000);
  assert.deepEqual(recorder.snapshot().map((r) => r.flagKey), ['pref-flag']);
});

test('an APIResponse without headerValue (request fixture) is read through headers()', async () => {
  const { encodeFlagHeader, trackResponseHeader, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const { value } = encodeFlagHeader([{ flagKey: 'api-flag', variantKey: 'on', providerId: 'statsig' }]);
  trackResponseHeader(recorder, { headers: () => ({ 'x-testchimp-flags': value }) });
  await recorder.drain(1000);
  const [entry] = recorder.snapshot();
  assert.equal(entry.flagKey, 'api-flag');
  assert.equal(entry.source, 'BACKEND');
});

test('a response without the header records nothing, and a throwing header read is swallowed', async () => {
  const { trackResponseHeader, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  trackResponseHeader(recorder, { headerValue: async () => null });
  trackResponseHeader(recorder, {
    headerValue: async () => {
      throw new Error('page closed');
    },
  });
  await recorder.drain(1000);
  assert.deepEqual(recorder.snapshot(), []);
});

test('the page init script records flags and forwards them through the context binding', () => {
  const { buildFlagInitScript, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const sandbox = runPageInitScript(buildFlagInitScript(), (batch) => recorder.recordFrontendBatch(batch));

  // The fake app: `@testchimp/flags/web` reports into the global the init script defined.
  sandbox.__TESTCHIMP_FLAGS__.record({ k: 'new-checkout', v: true, p: 'launchdarkly' });
  sandbox.__TESTCHIMP_FLAGS__.record({ k: 'new-checkout', v: true, p: 'launchdarkly' });
  sandbox.__TESTCHIMP_FLAGS__.record({ k: 'price-test', v: 'control', p: 'posthog' });
  sandbox.__TESTCHIMP_FLAGS__.record({ k: '' });
  sandbox.__TESTCHIMP_FLAGS__.flush();

  const byKey = Object.fromEntries(recorder.snapshot().map((r) => [r.flagKey, r]));
  assert.equal(byKey['new-checkout'].variantKey, 'true');
  assert.equal(byKey['new-checkout'].count, 2);
  assert.equal(byKey['new-checkout'].source, 'FRONTEND');
  assert.equal(byKey['new-checkout'].providerId, 'launchdarkly');
  assert.equal(byKey['price-test'].variantKey, 'control');
  assert.equal(Object.keys(byKey).length, 2);
});

test('the init script keeps one global: running it twice does not reset the queue', () => {
  const { buildFlagInitScript, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const script = buildFlagInitScript();
  const sandbox = runPageInitScript(script, (batch) => recorder.recordFrontendBatch(batch));
  sandbox.__TESTCHIMP_FLAGS__.record({ k: 'a', v: 'on', p: 'statsig' });
  vm.runInContext(script, sandbox);
  sandbox.__TESTCHIMP_FLAGS__.flush();
  assert.deepEqual(
    recorder.snapshot().map((r) => r.flagKey),
    ['a']
  );
});

test('two recorders on two contexts never attribute evaluations to each other', async () => {
  const { attachFlagCapture, FlagEvaluationRecorder } = capture();
  const recA = new FlagEvaluationRecorder(true, 0);
  const recB = new FlagEvaluationRecorder(true, 0);
  const ctxA = fakeContext();
  const ctxB = fakeContext();
  await attachFlagCapture(ctxA, recA);
  await attachFlagCapture(ctxB, recB);

  ctxA.bindings.get('__testchimpFlagBatch')(null, [{ k: 'only-a', v: true, p: 'launchdarkly' }]);
  ctxB.bindings.get('__testchimpFlagBatch')(null, [{ k: 'only-b', v: 'x', p: 'posthog' }]);

  assert.deepEqual(
    recA.snapshot().map((r) => r.flagKey),
    ['only-a']
  );
  assert.deepEqual(
    recB.snapshot().map((r) => r.flagKey),
    ['only-b']
  );
});

test('attachFlagCapture is idempotent per context', async () => {
  const { attachFlagCapture, FlagEvaluationRecorder } = capture();
  const ctx = fakeContext();
  const recorder = new FlagEvaluationRecorder(true, 0);
  await attachFlagCapture(ctx, recorder);
  await attachFlagCapture(ctx, recorder);
  assert.equal(ctx.exposeBindingCalls, 1);
  assert.equal(ctx.addInitScriptCalls, 1);
});

test('TESTCHIMP_DISABLE_FLAG_CAPTURE=1 means no init script, no binding and no response listener', async () => {
  process.env.TESTCHIMP_DISABLE_FLAG_CAPTURE = '1';
  const { attachFlagCapture, attachFlagCapturePage, FlagEvaluationRecorder, isFlagCaptureEnabled } = capture();
  assert.equal(isFlagCaptureEnabled(), false);
  const recorder = new FlagEvaluationRecorder(false, 0);
  const ctx = fakeContext();
  await attachFlagCapture(ctx, recorder);
  attachFlagCapturePage({ route() {}, unroute() {} }, recorder);
  assert.equal(ctx.exposeBindingCalls, 0);
  assert.equal(ctx.addInitScriptCalls, 0);
  assert.equal(ctx.listeners.response, undefined);
  assert.equal(ctx.routeCalls, 0);
});

test('a malformed header from a page does not change how the test runs', async () => {
  const { attachFlagCapture, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const ctx = fakeContext();
  await attachFlagCapture(ctx, recorder);
  const onResponse = ctx.listeners.response[0];
  onResponse({ headerValue: async () => 'v1.%%%' });
  await recorder.drain(1000);
  assert.deepEqual(recorder.snapshot(), []);
});

test('LaunchDarkly evalx bootstrap pins each flag value as FORCED', () => {
  const { forcedFlagsForMock } = capture();
  const body = {
    'new-checkout': { value: true, variation: 0, version: 3 },
    'price-band': { value: 'gold', variation: 2, version: 9 },
  };
  const flags = forcedFlagsForMock('https://clientsdk.launchdarkly.com/sdk/evalx/env123/contexts/abc', body, undefined);
  const byKey = Object.fromEntries(flags.map((f) => [f.flagKey, f]));
  assert.equal(byKey['new-checkout'].variantKey, 'true');
  assert.equal(byKey['price-band'].variantKey, 'gold');
  assert.equal(byKey['new-checkout'].providerId, 'launchdarkly');
  assert.deepEqual(
    forcedFlagsForMock('https://clientsdk.launchdarkly.com/sdk/evalx/env123/contexts/abc', 'not-an-object', undefined),
    []
  );
});

test('PostHog /decide and /flags bootstrap shapes are parsed', () => {
  const { forcedFlagsForMock } = capture();
  const decide = forcedFlagsForMock(
    'https://eu.i.posthog.com/decide/?v=3',
    { featureFlags: { 'price-test': 'control', 'dark-mode': true } },
    undefined
  );
  const byDecide = Object.fromEntries(decide.map((f) => [f.flagKey, f]));
  assert.equal(byDecide['price-test'].variantKey, 'control');
  assert.equal(byDecide['dark-mode'].variantKey, 'true');
  assert.equal(byDecide['dark-mode'].providerId, 'posthog');

  const flags = forcedFlagsForMock(
    'https://eu.posthog.com/flags?v=2',
    { flags: { exp: { enabled: true, variant: 'b' }, plain: { enabled: false } } },
    undefined
  );
  const byFlags = Object.fromEntries(flags.map((f) => [f.flagKey, f]));
  assert.equal(byFlags.exp.variantKey, 'b');
  assert.equal(byFlags.plain.variantKey, 'false');
});

test('Statsig initialize gates are recorded only when the request asks for hash: none', () => {
  const { forcedFlagsForMock } = capture();
  const body = {
    feature_gates: {
      h1: { name: 'new-nav', value: true },
      h2: { name: 'old-nav', value: false },
    },
  };
  const url = 'https://api.statsig.com/v1/initialize';
  assert.deepEqual(forcedFlagsForMock(url, body, { hash: 'sha256' }), []);
  const gates = forcedFlagsForMock(url, body, { hash: 'none' });
  const byKey = Object.fromEntries(gates.map((f) => [f.flagKey, f]));
  assert.equal(byKey['new-nav'].variantKey, 'true');
  assert.equal(byKey['old-nav'].variantKey, 'false');
  assert.equal(byKey['old-nav'].providerId, 'statsig');
});

test('an unknown URL never produces forced flags', () => {
  const { forcedFlagsForMock } = capture();
  assert.deepEqual(forcedFlagsForMock('https://example.com/api/orders', { a: 1 }, undefined), []);
  assert.deepEqual(forcedFlagsForMock('not a url', {}, undefined), []);
});

test('route wrapper passes the original arguments through and records a mocked provider bootstrap as FORCED', () => {
  const { wrapRouteForForcedFlags, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const route = fakeRoute('https://clientsdk.launchdarkly.com/sdk/evalx/env/contexts/x', undefined);
  wrapRouteForForcedFlags(route, recorder);

  const options = { json: { 'new-checkout': { value: true, variation: 0, version: 1 } }, status: 200 };
  const result = route.fulfill(options);

  assert.equal(result, 'fulfilled');
  assert.equal(route.calls.length, 1);
  assert.equal(route.calls[0], options, 'the original options object is passed through unchanged');
  const [entry] = recorder.snapshot();
  assert.equal(entry.flagKey, 'new-checkout');
  assert.equal(entry.source, 'FORCED');
  assert.equal(entry.providerId, 'launchdarkly');
});

test('route wrapper reads a text body and still forwards the call for non-provider URLs', () => {
  const { wrapRouteForForcedFlags, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const route = fakeRoute('https://example.com/api/orders', undefined);
  wrapRouteForForcedFlags(route, recorder);
  route.fulfill({ body: JSON.stringify([{ id: 1 }]), status: 200 });
  assert.equal(route.calls.length, 1);
  assert.deepEqual(recorder.snapshot(), []);
});

test('route wrapper swallows a failing classifier and still fulfills the route', () => {
  const { wrapRouteForForcedFlags, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  const route = fakeRoute('https://clientsdk.launchdarkly.com/sdk/evalx/env/contexts/x', undefined);
  route.request = () => {
    throw new Error('request gone');
  };
  wrapRouteForForcedFlags(route, recorder);
  assert.equal(route.fulfill({ json: {} }), 'fulfilled');
  assert.equal(route.calls.length, 1);
});

test('testchimp.flags.force records a FORCED arm for the running test, and is a no-op without one', () => {
  const { testchimp, setActiveFlagRecorder, FlagEvaluationRecorder } = capture();
  const recorder = new FlagEvaluationRecorder(true, 0);
  setActiveFlagRecorder(recorder);
  testchimp.flags.force('new-checkout', true);
  testchimp.flags.force('price-test', 'control');
  const byKey = Object.fromEntries(recorder.snapshot().map((r) => [r.flagKey, r]));
  assert.equal(byKey['new-checkout'].variantKey, 'true');
  assert.equal(byKey['new-checkout'].source, 'FORCED');
  assert.equal(byKey['price-test'].variantKey, 'control');

  setActiveFlagRecorder(null);
  assert.doesNotThrow(() => testchimp.flags.force('orphan', 'on'));
});

test('flushFlagCapture attaches nothing when nothing was recorded', async () => {
  const { flushFlagCapture, FlagEvaluationRecorder } = capture();
  const attached = [];
  const testInfo = { attach: async (name, opts) => attached.push({ name, opts }) };
  await flushFlagCapture(new FlagEvaluationRecorder(true, 0), testInfo);
  assert.equal(attached.length, 0);
});

test('flushFlagCapture attaches the aggregate as JSON that the reporter parses back', async () => {
  const { flushFlagCapture, FlagEvaluationRecorder, parseFlagAttachment, FLAG_CAPTURE_ATTACHMENT_NAME } = capture();
  const recorder = new FlagEvaluationRecorder(true, 2);
  recorder.record('new-checkout', 'true', 'FORCED', 'launchdarkly');
  recorder.record('new-checkout', 'true', 'FORCED', 'launchdarkly');
  const attached = [];
  await flushFlagCapture(recorder, { attach: async (name, opts) => attached.push({ name, opts }) });

  assert.equal(attached.length, 1);
  assert.equal(attached[0].name, FLAG_CAPTURE_ATTACHMENT_NAME);
  assert.equal(attached[0].opts.contentType, 'application/json');
  const [record] = parseFlagAttachment(attached[0].opts.body);
  assert.equal(record.flagKey, 'new-checkout');
  assert.equal(record.count, 2);
  assert.equal(record.retryCount, 2);
  assert.equal(record.source, 'FORCED');
});

test('parseFlagAttachment ignores malformed attachment content', () => {
  const { parseFlagAttachment } = capture();
  assert.deepEqual(parseFlagAttachment('not json'), []);
  assert.deepEqual(parseFlagAttachment(Buffer.from('{"evaluations":"nope"}')), []);
  assert.deepEqual(parseFlagAttachment(Buffer.from('{"evaluations":[{"flagKey":1}]}')), []);
});

test('a disabled recorder records nothing and flushes nothing', async () => {
  const { FlagEvaluationRecorder, flushFlagCapture } = capture();
  const recorder = new FlagEvaluationRecorder(false, 0);
  recorder.record('x', 'on', 'FORCED');
  recorder.recordFrontendBatch([{ k: 'x', v: 'on' }]);
  assert.equal(recorder.recordBackendHeader('v1.garbage'), true);
  assert.deepEqual(recorder.snapshot(), []);
  const attached = [];
  await flushFlagCapture(recorder, { attach: async () => attached.push(1) });
  assert.equal(attached.length, 0);
});

test('long variant values are cut to the length the server and @testchimp/flags use', () => {
  const { FlagEvaluationRecorder, MAX_VARIANT_LENGTH } = capture();
  const recorder = new FlagEvaluationRecorder();
  recorder.record('copy', 'x'.repeat(300), 'FORCED', 'statsig');
  recorder.record('copy', 'x'.repeat(200), 'FORCED', 'statsig');
  const [entry, ...rest] = recorder.snapshot();
  assert.equal(rest.length, 0, 'both values share the truncated key');
  assert.equal(entry.variantKey.length, MAX_VARIANT_LENGTH);
  assert.equal(entry.count, 2);
});
