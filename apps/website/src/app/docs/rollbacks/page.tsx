/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 */
import { RotateCcw, ArrowRight } from "lucide-react";

const CSS = `
.sf .apihero{padding-top:104px}
.sf .apihero h1{font-size:clamp(32px,4.4vw,52px);margin:14px 0 16px;letter-spacing:-.02em}
.sf .apihero .lead{max-width:60ch;font-size:18px;color:var(--ink2)}
.sf .apisec{border-top:1px solid var(--line);padding:44px 0 0;margin-top:44px}
.sf .apisec > h2{font-size:clamp(24px,3vw,32px);margin:0 0 8px}
.sf .apisec > .si{color:var(--ink2);max-width:66ch;margin:0 0 22px;font-size:15.5px}
.sf .apisec p{color:var(--ink2);font-size:15px;max-width:66ch}
.sf .apisec code{font-family:var(--mono);font-size:13px;color:var(--forge2);background:rgba(242,85,29,.08);padding:1px 5px;border-radius:5px}
.sf .code{border-radius:12px;overflow:hidden;border:1px solid #2a231c;background:#1b1611;margin:14px 0 6px}
.sf .code pre{margin:0;padding:16px 18px;overflow-x:auto;font-family:var(--mono);font-size:13px;line-height:1.9;color:#f1ede4}
.sf .code .k{color:var(--ember)} .sf .code .s{color:#5fd39a} .sf .code .c{color:#8a8078} .sf .code .u{color:var(--forge)} .sf .code .fn{color:#e0b357}
.sf .steps{display:grid;gap:12px;margin:8px 0}
.sf .step{display:flex;gap:14px;align-items:flex-start;border:1px solid var(--line);border-radius:14px;background:#fff;padding:16px 18px}
.sf .step .n{flex:0 0 auto;width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:rgba(242,85,29,.1);color:var(--forge2);font-family:var(--mono);font-weight:600;font-size:14px}
.sf .step h4{margin:2px 0 4px;font-size:16px}
.sf .step p{margin:0;font-size:14px;color:var(--ink2)}
.sf .callout{border-left:3px solid var(--forge);background:rgba(242,85,29,.05);border-radius:0 10px 10px 0;padding:12px 16px;margin:14px 0;font-size:14px;color:var(--ink2)}
.sf .callout b{color:var(--ink)}
`;

export default function RollbacksPage() {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />

      <section className="wrap apihero">
        <span className="eyebrow" data-reveal="1">Rollbacks</span>
        <h1 data-reveal="1">
          <RotateCcw size={32} style={{ verticalAlign: "-5px", marginRight: 10, color: "var(--forge)" }} />
          Roll back in one call
        </h1>
        <p className="lead" data-reveal="1">
          Every build is immutable and its output is retained, so shipping an older version again is
          instant — SpinForge re-deploys the version you already built. No rebuild, no waiting.
        </p>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>How rollback works</h2>
        <p className="si">Each successful build keeps its output: a container image in the cluster registry, or a static artifact on disk. Rolling back simply re-runs that build&apos;s <b>deploy</b> stage against the retained output.</p>
        <div className="steps">
          <div className="step"><span className="n">1</span><div><h4>Builds are versioned &amp; kept</h4><p>Every build tags its image (<code>…:b_01…</code>) or stores its artifact. Nothing is overwritten — each version stays addressable by its build id.</p></div></div>
          <div className="step"><span className="n">2</span><div><h4>Re-deploy the old build</h4><p>Re-running the deploy stage of an earlier build ships that exact output — the build step is skipped because the artifact already exists.</p></div></div>
          <div className="step"><span className="n">3</span><div><h4>The router swaps the backend</h4><p>The app rolls to that version and the router points traffic at it. No downtime, no DNS change.</p></div></div>
        </div>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Find the version to roll back to</h2>
        <p className="si">List builds for the pipeline, newest first, and pick a <code>succeeded</code> one.</p>
        <div className="code"><pre><code><span className="fn">curl</span>{` https://build.spinforge.dev/_api/customer/builds?pipelineId=pl_… \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span></code></pre></div>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Roll back to a previous build</h2>
        <p className="si">Re-run that build&apos;s deploy stage. The app rolls to it — no rebuild.</p>
        <div className="code"><pre><code><span className="fn">curl</span>{` -X POST \\
  https://build.spinforge.dev/_api/customer/builds/`}<span className="u">b_OLD</span>{`/stages/deploy/retry \\
  -H `}<span className="s">&quot;Authorization: Bearer sfc_…&quot;</span>{` -H `}<span className="s">&quot;Content-Type: application/json&quot;</span>{` -d `}<span className="s">&apos;{}&apos;</span></code></pre></div>
        <p>Returns the build record with <code>status: &quot;queued&quot;</code>. Track it via <code>GET …/builds/{"{"}id{"}"}</code> or the live SSE stream until <code>succeeded</code> — the full contract is in the <a href="/docs/api/deploy">Deploy &amp; Builds API</a>.</p>
      </section>

      <section className="wrap apisec" data-reveal="1">
        <h2>Previews</h2>
        <p className="si">Because every build produces its own retained, versioned artifact/image, you can deploy any build to <i>its own</i> domain — a preview subdomain — and verify it before promoting it to production. The same immutability that makes rollback instant makes previews free.</p>
        <div className="callout">A preview is just a deploy of a specific build to a separate domain. Promote by pointing your production domain at that build (or re-deploy it there); roll back the same way.</div>
      </section>

      <section className="wrap" style={{ paddingTop: 20, paddingBottom: 110 }}>
        <div className="cta" data-reveal="1">
          <div className="cgrain" />
          <h2>Ship confidently. Roll back instantly.</h2>
          <p>Every deploy is a version you can return to in one call.</p>
          <div className="cta-row">
            <a className="btn-white" href="/signup">Get started free <ArrowRight size={16} strokeWidth={2.4} /></a>
            <a className="btn-clear" href="/docs/api/deploy">Deploy &amp; Builds API</a>
          </div>
        </div>
      </section>
    </>
  );
}
