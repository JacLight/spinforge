/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 */
import { Rocket, ArrowRight } from "lucide-react";

// API-doc styling, scoped under .sf so it sits inside the shared forge design
// system (same tokens: --forge, --ember, --ink, --line, --mono).
const CSS = `
.sf .apihero{padding-top:104px}
.sf .apihero h1{font-size:clamp(32px,4.4vw,52px);margin:14px 0 16px;letter-spacing:-.02em}
.sf .apihero .lead{max-width:60ch;font-size:18px;color:var(--ink2)}
.sf .bases{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:28px 0 8px}
@media(max-width:720px){.sf .bases{grid-template-columns:1fr}}
.sf .base{border:1px solid var(--line);border-radius:14px;padding:16px 18px;background:#fff}
.sf .base .k{font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:var(--ink3)}
.sf .base .v{font-family:var(--mono);font-size:14px;color:var(--forge);margin-top:6px;word-break:break-all}
.sf .base .d{font-size:13.5px;color:var(--ink2);margin-top:6px}
.sf .apisec{border-top:1px solid var(--line);padding:44px 0 0;margin-top:44px}
.sf .apisec > h2{font-size:clamp(24px,3vw,32px);margin:0 0 8px}
.sf .apisec > .si{color:var(--ink2);max-width:64ch;margin:0 0 22px;font-size:15.5px}
.sf .ep{border:1px solid var(--line);border-radius:14px;background:#fff;margin:14px 0;overflow:hidden}
.sf .ephead{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:14px 16px;border-bottom:1px solid var(--line)}
.sf .verb{font-family:var(--mono);font-weight:600;font-size:12px;letter-spacing:.03em;padding:4px 9px;border-radius:7px}
.sf .verb.get{color:#1f7a4d;background:rgba(38,147,95,.13)}
.sf .verb.post{color:var(--forge2);background:rgba(242,85,29,.12)}
.sf .verb.put{color:#a1670a;background:rgba(255,171,61,.16)}
.sf .verb.del{color:#b42318;background:rgba(180,35,24,.11)}
.sf .verb.sse{color:#5a51c9;background:rgba(90,81,201,.13)}
.sf .epath{font-family:var(--mono);font-size:14px;color:var(--ink);word-break:break-all}
.sf .epath .h{color:var(--ink3)}
.sf .epath .var{color:var(--forge)}
.sf .epbody{padding:16px}
.sf .epbody p{margin:0 0 12px;color:var(--ink2);font-size:14.5px}
.sf .epbody p:last-child{margin-bottom:0}
.sf .code{border-radius:12px;overflow:hidden;border:1px solid #2a231c;background:#1b1611;margin:0 0 6px}
.sf .code pre{margin:0;padding:16px 18px;overflow-x:auto;font-family:var(--mono);font-size:13px;line-height:1.9;color:#f1ede4}
.sf .code .k{color:var(--ember)} .sf .code .s{color:#5fd39a} .sf .code .c{color:#8a8078}
.sf .code .u{color:var(--forge)} .sf .code .fn{color:#e0b357}
.sf .lbl{font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:var(--ink3);margin:14px 0 7px}
.sf table.ptab{width:100%;border-collapse:collapse;margin:4px 0 14px;font-size:14px}
.sf table.ptab th,.sf table.ptab td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
.sf table.ptab th{font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink3)}
.sf table.ptab td code,.sf .epbody code{font-family:var(--mono);font-size:13px;color:var(--forge2);background:rgba(242,85,29,.08);padding:1px 5px;border-radius:5px}
.sf .req{color:#b42318;font-family:var(--mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.04em}
.sf .opt{color:var(--ink3);font-family:var(--mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.04em}
.sf .callout{border-left:3px solid var(--forge);background:rgba(242,85,29,.05);border-radius:0 10px 10px 0;padding:12px 16px;margin:14px 0;font-size:14px;color:var(--ink2)}
.sf .callout b{color:var(--ink)}
.sf .pills{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 12px}
.sf .pill{font-family:var(--mono);font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);color:var(--ink2)}
`;

// Endpoint header
function Ep({ m, path, children }: { m: string; path: React.ReactNode; children?: React.ReactNode }) {
  const cls = m === "GET" ? "get" : m === "POST" ? "post" : m === "PUT" ? "put" : m === "DELETE" ? "del" : "sse";
  return (
    <div className="ep">
      <div className="ephead">
        <span className={`verb ${cls}`}>{m}</span>
        <span className="epath">{path}</span>
      </div>
      {children ? <div className="epbody">{children}</div> : null}
    </div>
  );
}

export default function DeployAPIPage() {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />

      <section className="wrap apihero">
        <span className="eyebrow" data-reveal="1">API Reference</span>
        <h1 data-reveal="1">Deploy &amp; Builds API</h1>
        <p className="lead" data-reveal="1">
          Ship a git repo or zip to a live HTTPS URL. SpinForge auto-detects the project type, builds
          it, deploys it, and gives you endpoints to watch progress, roll back, attach domains, and
          tear it all down.
        </p>
        <div className="bases" data-reveal="1">
          <div className="base">
            <div className="k">Build service</div>
            <div className="v">https://build.spinforge.dev</div>
            <div className="d">Detection, pipelines, builds, artifacts, rollback, delete.</div>
          </div>
          <div className="base">
            <div className="k">Hosting service</div>
            <div className="v">https://api.spinforge.dev</div>
            <div className="d">Sites, domains &amp; aliases, TLS.</div>
          </div>
        </div>
        <p className="lead" style={{ marginTop: 18, fontSize: 15 }}>
          Authenticate every call with the customer token your integration receives from
          {" "}<a href="/docs/partners/auth">partner auth</a>:
        </p>
        <div className="code" data-reveal="1">
          <pre><code>Authorization: Bearer <span className="s">sfc_your_customer_token</span></code></pre>
        </div>
        <div className="callout" data-reveal="1">
          The live <b>stream</b> endpoints accept the token as <code>?access_token=</code> instead —
          EventSource can&apos;t set headers.
        </div>
      </section>

      {/* Detect */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Detect a repository</h2>
        <p className="si">Read-only. SpinForge shallow-clones the repo and classifies it with AI — static site vs. container — returning the build commands it would use.</p>
        <Ep m="POST" path={<><span className="h">build.spinforge.dev</span>/_api/customer/pipelines/detect</>}>
          <table className="ptab">
            <thead><tr><th>Field</th><th>Type</th><th></th><th>Description</th></tr></thead>
            <tbody>
              <tr><td><code>url</code></td><td>string</td><td><span className="req">required</span></td><td>Git repository URL.</td></tr>
              <tr><td><code>ref</code></td><td>string</td><td><span className="opt">optional</span></td><td>Branch, tag, or commit.</td></tr>
              <tr><td><code>rootDir</code></td><td>string</td><td><span className="opt">optional</span></td><td>Subdirectory for a monorepo.</td></tr>
              <tr><td><code>token</code></td><td>string</td><td><span className="opt">optional</span></td><td>Access token for a private repo.</td></tr>
            </tbody>
          </table>
          <div className="lbl">Response — a Node/Express server</div>
          <div className="code"><pre><code>{`{
  `}<span className="k">&quot;type&quot;</span>{`: `}<span className="s">&quot;container&quot;</span>{`,
  `}<span className="k">&quot;framework&quot;</span>{`: `}<span className="s">&quot;express&quot;</span>{`,
  `}<span className="k">&quot;startCommand&quot;</span>{`: `}<span className="s">&quot;node index.js&quot;</span>{`,
  `}<span className="k">&quot;installCommands&quot;</span>{`: [`}<span className="s">&quot;npm ci&quot;</span>{`],
  `}<span className="k">&quot;outputDir&quot;</span>{`: null,
  `}<span className="k">&quot;confidence&quot;</span>{`: 0.98
}`}</code></pre></div>
          <p><code>type</code> is <code>static</code> (a folder served from the edge) or <code>container</code> (a long-running process). A Flutter web app returns <code>static</code> with <code>flutter build web</code> → <code>build/web</code>.</p>
        </Ep>
      </section>

      {/* Deploy */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Deploy a project</h2>
        <p className="si">Point at a repo, get a running app — detect, build, and deploy in one call. The response returns the <code>build.id</code> and a <code>monitor</code> block describing how to track it.</p>
        <Ep m="POST" path={<><span className="h">build.spinforge.dev</span>/_api/customer/pipelines/auto</>}>
          <div className="lbl">Request</div>
          <div className="code"><pre><code><span className="fn">curl</span>{` -X POST https://build.spinforge.dev/_api/customer/pipelines/auto \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span>{` \\
  -H `}<span className="s">&quot;Content-Type: application/json&quot;</span>{` \\
  -d `}<span className="s">{`'{"url":"https://github.com/acme/api","domain":"api.acme.app","createApp":true,"mode":"deploy"}'`}</span></code></pre></div>
          <div className="lbl">Response</div>
          <div className="code"><pre><code>{`{
  `}<span className="k">&quot;pipeline&quot;</span>{`: { `}<span className="k">&quot;id&quot;</span>{`: `}<span className="s">&quot;pl_…&quot;</span>{`, `}<span className="k">&quot;type&quot;</span>{`: `}<span className="s">&quot;container&quot;</span>{` },
  `}<span className="k">&quot;build&quot;</span>{`: {
    `}<span className="k">&quot;id&quot;</span>{`: `}<span className="s">&quot;b_01…&quot;</span>{`, `}<span className="k">&quot;status&quot;</span>{`: `}<span className="s">&quot;queued&quot;</span>{`,
    `}<span className="k">&quot;monitor&quot;</span>{`: {
      `}<span className="k">&quot;self&quot;</span>{`:   `}<span className="s">&quot;…/builds/b_01…&quot;</span>{`,
      `}<span className="k">&quot;stream&quot;</span>{`: `}<span className="s">&quot;…/builds/b_01…/stream&quot;</span>{`,
      `}<span className="k">&quot;poll&quot;</span>{`:   { `}<span className="k">&quot;everyMs&quot;</span>{`: 2000, `}<span className="k">&quot;doneWhen&quot;</span>{`: `}<span className="s">&quot;status ∈ [succeeded, failed, canceled]&quot;</span>{` }
    }
  }
}`}</code></pre></div>
          <div className="callout"><b>Fields:</b> <code>url</code> (required), <code>domain</code> (required unless <code>mode:&quot;build&quot;</code>), <code>createApp</code>, <code>mode</code> (<code>deploy</code>|<code>build</code>), plus <code>ref</code>/<code>rootDir</code>/<code>token</code>. Zip deploys post the archive as multipart to <code>/_api/customer/builds</code> and return the same <code>monitor</code>.</div>
        </Ep>
      </section>

      {/* Monitor */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Monitor a build</h2>
        <p className="si">The full record: overall status, every stage, timings, and each stage&apos;s <code>outputs</code> (where artifacts and image refs live).</p>
        <Ep m="GET" path={<><span className="h">build.spinforge.dev</span>/_api/customer/builds/<span className="var">{`{buildId}`}</span></>} />
        <Ep m="GET" path={<>…/builds/<span className="var">{`{buildId}`}</span>/stages/<span className="var">{`{stageId}`}</span></>}>One stage + its events and recent log.</Ep>
        <Ep m="GET" path={<>…/builds/<span className="var">{`{buildId}`}</span>/events</>}>Build-level lifecycle events.</Ep>
        <Ep m="GET" path={<>…/builds?pipelineId=&amp;status=&amp;limit=&amp;offset=</>}>List and filter builds (scoped to your customer).</Ep>
        <div className="lbl">Live stream (SSE)</div>
        <Ep m="SSE" path={<>…/builds/<span className="var">{`{buildId}`}</span>/stream?access_token=<span className="var">…</span></>}>
          <div className="code"><pre><code><span className="k">const</span>{` es = `}<span className="k">new</span>{` `}<span className="fn">EventSource</span>{`(`}<span className="s">{'`…/builds/${id}/stream?access_token=${token}`'}</span>{`);
es.onmessage = (e) => {
  `}<span className="k">const</span>{` ev = JSON.parse(e.data);
  `}<span className="k">if</span>{` (ev.kind === `}<span className="s">&quot;end&quot;</span>{`) es.close();  `}<span className="c">// ev.status is final</span></code></pre></div>
        </Ep>
      </section>

      {/* Artifacts + rollback */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Artifacts &amp; rollback</h2>
        <p className="si">Artifacts are listed in a build&apos;s stage <code>outputs</code>; download any by key. Roll back by re-running an old build&apos;s deploy stage — no rebuild.</p>
        <Ep m="GET" path={<>…/builds/<span className="var">{`{buildId}`}</span>/artifacts/<span className="var">{`{stageId}`}</span>/<span className="var">{`{key}`}</span></>}>
          <p>Keys come from the stage&apos;s <code>outputs</code>: <code>artifactPath</code>, <code>artifactZip</code>, <code>imageRef</code>, <code>url</code>. Files stream; a directory streams as a zip; <code>url</code> 302-redirects; <code>imageRef</code> returns the registry coordinate.</p>
        </Ep>
        <Ep m="POST" path={<>…/builds/<span className="var">{`{oldBuildId}`}</span>/stages/deploy/retry</>}>
          <p>Re-deploys that build&apos;s retained image/artifact — the app rolls to that version. Returns the build record; track it to <code>succeeded</code>.</p>
        </Ep>
      </section>

      {/* Domains */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Attach a domain</h2>
        <p className="si">Add custom domains and aliases to a running app. <b>No rebuild, no redeploy</b> — the router picks up the hostname and a TLS cert is auto-issued. Send the full desired alias set each call.</p>
        <Ep m="PUT" path={<><span className="h">api.spinforge.dev</span>/_api/customer/sites/<span className="var">{`{primaryDomain}`}</span></>}>
          <div className="code"><pre><code><span className="fn">curl</span>{` -X PUT https://api.spinforge.dev/_api/customer/sites/api.acme.app \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span>{` \\
  -d `}<span className="s">{`'{"aliases":["www.acme.app","acme.app"]}'`}</span></code></pre></div>
          <p>Point DNS (CNAME/A) at SpinForge for external domains; <code>*.spinforge.dev</code> is automatic. New aliases go live within ~60s once the cert issues.</p>
        </Ep>
      </section>

      {/* Delete */}
      <section className="wrap apisec" data-reveal="1">
        <h2>Delete resources</h2>
        <p className="si">One call removes an entire project by domain — hosting, pipelines, builds, artifacts, and registry images. Or delete each resource granularly.</p>
        <Ep m="DELETE" path={<><span className="h">build.spinforge.dev</span>/_api/customer/apps/by-domain/<span className="var">{`{domain}`}</span></>}>
          <p><b>Delete the whole project by domain.</b> Tears down the site (Nomad job, files, aliases, certs, pointers) <i>and</i> every pipeline that deploys to it, with their builds, artifacts, and images. Keyed by domain — no appId or pipeline ids needed. <code>?keepBuilds=true</code> keeps build history. Returns a manifest of everything removed.</p>
          <div className="code"><pre><code>{`{
  `}<span className="k">&quot;ok&quot;</span>{`: true,
  `}<span className="k">&quot;manifest&quot;</span>{`: {
    `}<span className="k">&quot;domain&quot;</span>{`: `}<span className="s">&quot;api.acme.app&quot;</span>{`,
    `}<span className="k">&quot;pipelines&quot;</span>{`: [ { `}<span className="k">&quot;pipelineId&quot;</span>{`: `}<span className="s">&quot;pl_…&quot;</span>{`, `}<span className="k">&quot;builds&quot;</span>{`: { `}<span className="k">&quot;count&quot;</span>{`: 4 }, `}<span className="k">&quot;deleted&quot;</span>{`: true } ],
    `}<span className="k">&quot;hosting&quot;</span>{`: { `}<span className="k">&quot;status&quot;</span>{`: 200 }
  }
}`}</code></pre></div>
        </Ep>
        <Ep m="DELETE" path={<><span className="h">api.spinforge.dev</span>/_api/customer/sites/<span className="var">{`{domain}`}</span></>}>Remove hosting only (job, files, aliases, certs, pointers) — this also cascades into the pipelines + builds that deploy to it.</Ep>
        <Ep m="DELETE" path={<>…/pipelines/<span className="var">{`{id}`}</span></>}>Delete a pipeline. <code>?purgeBuilds=true</code> also removes its builds and artifacts.</Ep>
        <Ep m="DELETE" path={<>…/builds/<span className="var">{`{id}`}</span></>}>Delete a build — record, streams, artifact dirs, registry image. <code>?keepArtifacts=true</code> drops only the record.</Ep>
        <Ep m="DELETE" path={<>…/builds/<span className="var">{`{id}`}</span>/artifacts</>}>Delete just the artifacts; keep the record.</Ep>
        <Ep m="DELETE" path={<><span className="h">build.spinforge.dev</span>/_api/customer/apps/<span className="var">{`{appId}`}</span></>}>
          <p><b>Cascade.</b> Tears down hosting and every pipeline that deploys to the app, with their builds, artifacts, and images. <code>?keepBuilds=true</code> keeps build history.</p>
        </Ep>
      </section>

      {/* Status */}
      <section className="wrap apisec" data-reveal="1" style={{ paddingBottom: 60 }}>
        <h2>Status reference</h2>
        <p className="si">A build is terminal at <code>succeeded</code>, <code>failed</code>, or <code>canceled</code> — poll or stream until then.</p>
        <div className="pills">
          <span className="pill">queued</span><span className="pill">running</span>
          <span className="pill">succeeded</span><span className="pill">failed</span><span className="pill">canceled</span>
        </div>
        <div className="callout"><b>Errors</b> return JSON with an <code>error</code> field: <code>400</code> bad request, <code>401</code> auth, <code>404</code> not found (also for another customer&apos;s resource), <code>409</code> conflict, <code>5xx</code> server-side.</div>
      </section>

      <section className="wrap" style={{ paddingBottom: 110 }}>
        <div className="cta" data-reveal="1">
          <div className="cgrain" />
          <h2>Nothing to configure. Just deploy.</h2>
          <p>Create an account and ship your first app over the API.</p>
          <div className="cta-row">
            <a className="btn-white" href="/signup">Get started free <ArrowRight size={16} strokeWidth={2.4} /></a>
            <a className="btn-clear" href="/docs/api">All API docs</a>
          </div>
        </div>
      </section>
    </>
  );
}
