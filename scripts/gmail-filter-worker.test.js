import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Use the same bundler and workerd dependencies as Wrangler.
const require = createRequire(import.meta.url);
const requireWrangler = createRequire(require.resolve('wrangler/package.json'));
const { buildSync } = requireWrangler('esbuild');
const { Miniflare, convertV4MiniflareOptions } = requireWrangler('miniflare');

test('the Cloudflare Worker accepts Gmail 204 and rejects redirects without following them', async (t) => {
    const worker = buildSync({
        stdin: {
            contents: `
                import { listGmailFilters } from './src/lib/email/gmail';
                export default { async fetch(request) {
                    try {
                        const token = new URL(request.url).pathname.slice(1);
                        return Response.json(await listGmailFilters(token));
                    } catch (error) {
                        return Response.json({ error: error.message }, { status: 502 });
                    }
                } };
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        format: 'esm',
        write: false,
    }).outputFiles[0].text;
    const runtime = { modules: true, compatibilityDate: '2026-03-01', compatibilityFlags: ['nodejs_compat'] };
    const mf = new Miniflare(
        convertV4MiniflareOptions({
            workers: [
                { name: 'probe', ...runtime, script: worker, outboundService: 'gmail-mock' },
                {
                    name: 'gmail-mock',
                    ...runtime,
                    script: `export default { fetch(request) {
                        if (request.url !== 'https://gmail.googleapis.com/gmail/v1/users/me/settings/filters') {
                            return new Response('Unexpected outbound destination', { status: 418 });
                        }
                        return request.headers.get('Authorization') === 'Bearer empty'
                            ? new Response(null, { status: 204 })
                            : Response.redirect('https://gmail.googleapis.com/must-not-be-followed', 302);
                    } };`,
                },
            ],
        })
    );
    t.after(() => mf.dispose());

    const empty = await mf.dispatchFetch('http://probe.test/empty');
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), []);

    const redirect = await mf.dispatchFetch('http://probe.test/redirect');
    assert.equal(redirect.status, 502);
    assert.match((await redirect.json()).error, /Gmail filter request failed \(302\)/);
});
