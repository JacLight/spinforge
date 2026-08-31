/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 *
 * Every docs page renders inside the shared forge design (SiteShell) so the
 * whole /docs section is one consistent site. Legacy pages authored with
 * Tailwind `prose` + indigo/gray utilities are re-mapped to the forge tokens
 * here (scoped to `.sf .prose` so it only touches docs content, never the
 * shared nav/footer or the newer full-bleed forge pages).
 */
import { SiteShell } from "@/components/site/Site";

const CSS = `
.sf .prose{max-width:820px;margin:0 auto;padding:104px 24px 96px}
.sf .prose h1{font-size:clamp(30px,4vw,44px);color:var(--ink);letter-spacing:-.02em;line-height:1.12;margin:0 0 16px}
.sf .prose h2{font-size:clamp(22px,2.6vw,29px);color:var(--ink);letter-spacing:-.01em;margin:40px 0 14px}
.sf .prose h3{font-size:19px;color:var(--ink);margin:26px 0 10px}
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
`;

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <SiteShell active="docs">
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      {children}
    </SiteShell>
  );
}
