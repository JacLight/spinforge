/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 */
import { Workflow, ArrowRight } from "lucide-react";

const CSS = `
.sf .apihero{padding-top:104px}
.sf .apihero h1{font-size:clamp(32px,4.4vw,52px);margin:14px 0 16px;letter-spacing:-.02em}
.sf .apihero .lead{max-width:60ch;font-size:18px;color:var(--ink2)}
.sf .apisec{border-top:1px solid var(--line);padding:44px 0 0;margin-top:44px}
.sf .apisec > h2{font-size:clamp(24px,3vw,32px);margin:0 0 8px}
.sf .apisec > .si{color:var(--ink2);max-width:66ch;margin:0 0 22px;font-size:15.5px}
.sf .apisec p{color:var(--ink2);font-size:15px;max-width:66ch}
.sf .apisec code{font-family:var(--mono);font-size:13px;color:var(--forge2);background:rgba(242,85,29,.08);padding:1px 5px;border-radius:5px}
.sf .steps{display:grid;gap:12px;margin:8px 0}
.sf .step{display:flex;gap:14px;align-items:flex-start;border:1px solid var(--line);border-radius:14px;background:#fff;padding:16px 18px}
.sf .step .n{flex:0 0 auto;width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:rgba(242,85,29,.1);color:var(--forge2);font-family:var(--mono);font-weight:600;font-size:14px}
.sf .step h4{margin:2px 0 4px;font-size:16px}
.sf .step p{margin:0;font-size:14px;color:var(--ink2)}
.sf .code{border-radius:12px;overflow:hidden;border:1px solid #2a231c;background:#1b1611;margin:14px 0 6px}
.sf .code pre{margin:0;padding:16px 18px;overflow-x:auto;font-family:var(--mono);font-size:13px;line-height:1.9;color:#f1ede4}
.sf .code .k{color:var(--ember)} .sf .code .s{color:#5fd39a} .sf .code .c{color:#8a8078} .sf .code .u{color:var(--forge)} .sf .code .fn{color:#e0b357}
.sf .grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:8px 0}
@media(max-width:720px){.sf .grid2{grid-template-columns:1fr}}
.sf .kv{border:1px solid var(--line);border-radius:14px;background:#fff;padding:16px 18px}
.sf .kv h4{margin:0 0 4px;font-size:15px}
.sf .kv p{margin:0;font-size:14px;color:var(--ink2)}
.sf .callout{border-left:3px solid var(--forge);background:rgba(242,85,29,.05);border-radius:0 10px 10px 0;padding:12px 16px;margin:14px 0;font-size:14px;color:var(--ink2)}
.sf .callout b{color:var(--ink)}
`;

export default function PipelinesPage() {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />

      <section className="wrap apihero">
        <span className="eyebrow" data-reveal="1">Build pipelines</span>
        <h1 data-reveal="1">
          <Workflow size={34} style={{ verticalAlign: "-6px", marginRight: 10, color: "var(--forge)" }} />
          From source to a running app
        </h1>
        <p className="lead" data-reveal="1">
          A pipeline turns a git repo or a zip into a deployed app through a small set of stages.
          SpinForge derives the pipeline for you — detection reads the project and picks the build and
          deploy stages — so &quot;deploy&quot; is one call, not a config file to hand-write.
        </p>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>The stages</h2>
        <p className="si">Every pipeline runs an ordered list of stages. A typical web app has two.</p>
        <div className="steps">
          <div className="step"><span className="n">1</span><div><h4>build</h4><p>Fetches the source (git clone or the uploaded zip), runs the build in an isolated runner, and collects the output — a folder of static files, or a container image pushed to the cluster registry.</p></div></div>
          <div className="step"><span className="n">2</span><div><h4>deploy</h4><p>Takes the build&apos;s output and serves it: static files go to the edge; a container image is scheduled and put behind the router with a TLS certificate.</p></div></div>
        </div>
        <div className="callout">Stages reference each other&apos;s outputs — the deploy stage consumes the build stage&apos;s <code>artifactPath</code> (static) or <code>imageRef</code> (container).</div>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Detection picks the shape</h2>
        <p className="si">SpinForge classifies the project — static site vs. container — and fills in the build commands, so you don&apos;t declare them.</p>
        <div className="grid2">
          <div className="kv"><h4>Static</h4><p>An SPA or plain HTML (React, Vue, Svelte, Astro, Flutter web). Built to a folder and served from the edge — no server process.</p></div>
          <div className="kv"><h4>Container</h4><p>A long-running server (Express, Nest, Next.js SSR, a Python/Go service). Built into an image and run as a container behind the router.</p></div>
        </div>
        <p>Detection is available on its own — preview what SpinForge would build before you deploy:</p>
        <div className="code"><pre><code><span className="fn">curl</span>{` -X POST https://build.spinforge.dev/_api/customer/pipelines/detect \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span>{` -d `}<span className="s">{`'{"url":"https://github.com/acme/app"}'`}</span></code></pre></div>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Trigger a pipeline</h2>
        <p className="si">Point at a repo — detect, build, and deploy in one call. The response carries the <code>build.id</code> and a <code>monitor</code> block to track progress.</p>
        <div className="code"><pre><code><span className="fn">curl</span>{` -X POST https://build.spinforge.dev/_api/customer/pipelines/auto \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span>{` -H `}<span className="s">&quot;Content-Type: application/json&quot;</span>{` \\
  -d `}<span className="s">{`'{"url":"https://github.com/acme/app","domain":"app.acme.app","createApp":true}'`}</span></code></pre></div>
        <p><b>Build-only:</b> pass <code>mode:&quot;build&quot;</code> to run the build and stop — you get an artifact, no deploy. <b>Zip:</b> post the archive as multipart to <code>/_api/customer/builds</code>; same stages. Full request/response detail is in the <a href="/docs/api/deploy">Deploy &amp; Builds API</a>.</p>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Reproducible &amp; cached</h2>
        <p className="si">Builds run in a clean, isolated runner each time, so a build is a pure function of the source — the same commit produces the same artifact. Layer caching keeps rebuilds fast, and every build&apos;s output is retained, which is what makes <a href="/docs/rollbacks">one-call rollback</a> instant.</p>
      </section>

      <section className="wrap" style={{ paddingTop: 20, paddingBottom: 110 }}>
        <div className="cta" data-reveal="1">
          <div className="cgrain" />
          <h2>Nothing to configure. Just deploy.</h2>
          <p>Point SpinForge at a repo and it builds the right pipeline for you.</p>
          <div className="cta-row">
            <a className="btn-white" href="/signup">Get started free <ArrowRight size={16} strokeWidth={2.4} /></a>
            <a className="btn-clear" href="/docs/api/deploy">Deploy &amp; Builds API</a>
          </div>
        </div>
      </section>
    </>
  );
}
