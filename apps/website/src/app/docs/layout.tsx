/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 *
 * Every docs page renders inside the shared forge design (SiteShell) with a
 * documentation sidebar, so the whole /docs section is one consistent, fully
 * navigable site. Legacy pages authored with Tailwind `prose` + indigo/gray
 * utilities are re-mapped to the forge tokens here (scoped to `.sf .prose` so
 * it only touches docs content). The newer full-bleed forge pages use `.wrap`
 * sections; inside the content column their page-level spacing is neutralized.
 */
import { SiteShell } from "@/components/site/Site";
import { DocsNav } from "@/components/site/DocsNav";

const CSS = `
.sf .docwrap{max-width:1200px;margin:0 auto;padding:0 24px;display:grid;grid-template-columns:236px minmax(0,1fr);gap:46px}
.sf .docside{position:sticky;top:82px;align-self:start;max-height:calc(100vh - 100px);overflow-y:auto;padding:96px 4px 40px}
.sf .docside .grp{font-family:var(--mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.11em;color:var(--ink3);margin:20px 10px 6px;font-weight:600}
.sf .docside a{display:block;font-size:13.5px;color:var(--ink2);padding:5px 10px;border-radius:8px;line-height:1.35;text-decoration:none}
.sf .docside a:hover{background:rgba(23,18,14,.045);color:var(--ink)}
.sf .docside a.on{background:rgba(242,85,29,.1);color:var(--forge2);font-weight:600}
.sf .docmain{min-width:0;padding:96px 0 100px}

/* Full-bleed forge API pages (deploy/pipelines/rollbacks): flatten their
   page-level spacing so they sit cleanly inside the content column. */
.sf .docmain .wrap{max-width:none;margin:0;padding-left:0;padding-right:0}
.sf .docmain .apihero{padding-top:0}
.sf .docmain > *:first-child .apihero,.sf .docmain .apihero:first-of-type{padding-top:0}
.sf .docmain .apisec{margin-top:40px;padding-top:36px}
.sf .docmain .cta{margin-top:8px}

/* Prose (legacy) pages: readable column, forge typography. */
.sf .prose{max-width:780px;margin:0;padding:0}
.sf .prose h1{font-size:clamp(28px,3.6vw,40px);color:var(--ink);letter-spacing:-.02em;line-height:1.14;margin:0 0 16px}
.sf .prose h2{font-size:clamp(21px,2.4vw,27px);color:var(--ink);letter-spacing:-.01em;margin:38px 0 13px}
.sf .prose h3{font-size:18px;color:var(--ink);margin:24px 0 9px}
.sf .prose h4{color:var(--ink)}
.sf .prose p,.sf .prose li{color:var(--ink2);font-size:15.5px;line-height:1.7}
.sf .prose a{color:var(--forge2);text-decoration:none}
.sf .prose a:hover{text-decoration:underline}
.sf .prose strong{color:var(--ink)}
.sf .prose hr{border:0;border-top:1px solid var(--line);margin:28px 0}
.sf .prose code{font-family:var(--mono);color:var(--forge2);background:rgba(242,85,29,.08);padding:1px 5px;border-radius:5px;font-size:.88em}
.sf .prose pre{border-radius:12px}
.sf .prose pre code{background:none!important;color:inherit;padding:0;font-size:13px}
/* Re-map the Tailwind utilities the legacy docs pages use → forge tokens. */
.sf .prose .text-gray-900{color:var(--ink)!important}
.sf .prose .text-gray-800,.sf .prose .text-gray-700,.sf .prose .text-gray-600{color:var(--ink2)!important}
.sf .prose .text-gray-500,.sf .prose .text-gray-400{color:var(--ink3)!important}
.sf .prose .text-indigo-600,.sf .prose .text-indigo-700,.sf .prose .text-indigo-800{color:var(--forge2)!important}
.sf .prose .text-indigo-900,.sf .prose .text-blue-900{color:var(--ink)!important}
.sf .prose .text-gray-100,.sf .prose .text-gray-200{color:#f1ede4!important}
.sf .prose .bg-white{background:#fff!important}
.sf .prose .bg-gray-50{background:rgba(23,18,14,.035)!important}
.sf .prose .bg-gray-100{background:rgba(23,18,14,.05)!important}
.sf .prose .bg-gray-900,.sf .prose .bg-gray-800,.sf .prose .bg-slate-900{background:#1b1611!important;border:1px solid #2a231c}
.sf .prose .border-gray-200,.sf .prose .border-gray-300{border-color:var(--line)!important}
.sf .prose .bg-indigo-50,.sf .prose .bg-blue-50{background:rgba(242,85,29,.06)!important}
.sf .prose .border-indigo-200,.sf .prose .border-blue-200{border-color:rgba(242,85,29,.24)!important}
.sf .prose .hover\\:border-indigo-300:hover,.sf .prose .hover\\:border-indigo-400:hover{border-color:var(--forge)!important}
.sf .prose .rounded-lg,.sf .prose .rounded-xl{border-radius:12px}

@media(max-width:900px){
  .sf .docwrap{grid-template-columns:1fr;gap:0;padding:0 18px}
  .sf .docside{position:static;max-height:none;overflow:visible;padding:84px 0 10px;margin-bottom:6px;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:2px}
  .sf .docside .grp{width:100%;margin:8px 8px 2px}
  .sf .docmain{padding:22px 0 80px}
}
`;

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <SiteShell active="docs">
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <div className="docwrap">
        <DocsNav />
        <main className="docmain">{children}</main>
      </div>
    </SiteShell>
  );
}
