/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 */
import { CheckCircle2, AlertTriangle, ArrowRight } from "lucide-react";
import Link from "next/link";

export default function PartnerIntegrationGuide() {
  return (
    <div className="prose prose-gray max-w-none">
      <h1 className="text-3xl font-bold text-gray-900 mb-4">Partner integration guide</h1>
      <p className="text-lg text-gray-600 mb-8">
        The correct end-to-end way to drive SpinForge from your platform — mint a token, deploy from
        source, watch the build, attach domains, and tear it all down. Follow this and the common
        failure modes below don&apos;t happen.
      </p>

      <h2 className="text-2xl font-bold text-gray-900 mb-4">The lifecycle</h2>

      <h3 className="text-xl font-semibold text-gray-900 mb-2">1. Mint a customer token</h3>
      <p className="text-gray-600 mb-3">
        Server-to-server, using your partner key. The response includes the <code>sfc_</code> token you
        use for everything else — <strong>and</strong> a <code>provisionedDomain</code> you must track.
      </p>
      <div className="bg-gray-900 rounded-lg p-4 mb-3 not-prose overflow-x-auto">
        <pre className="text-gray-100 text-sm"><code>{`POST https://api.spinforge.dev/_partners/auth
X-Partner-Key: sfpk_...
{ "token": "<end-user-token>", "projectName": "acme" }

→ { "token": "sfc_…", "customerId": "…", "expiresAt": "…",
    "provisionedDomain": "acme-<org>.spinforge.dev" }`}</code></pre>
      </div>
      <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 not-prose mb-8">
        <p className="text-sm text-amber-900 mb-0 flex items-start">
          <AlertTriangle className="h-4 w-4 mr-2 mt-0.5 flex-shrink-0" />
          <span><strong>Record <code>provisionedDomain</code>.</strong> SpinForge auto-provisions this
          hostname during auth. If you don&apos;t track it, it becomes an orphan your delete never
          removes. Delete it alongside your own hostname on teardown.</span>
        </p>
      </div>

      <h3 className="text-xl font-semibold text-gray-900 mb-2">2. Deploy from source — don&apos;t declare the build type</h3>
      <p className="text-gray-600 mb-3">
        Send the repo or zip; SpinForge detects static vs. container <strong>from the actual code</strong>
        and builds it the right way. You do not need to (and should not try to) tell it whether the
        project is static or a server — that decision is made from the source at build time.
      </p>
      <div className="bg-gray-900 rounded-lg p-4 mb-6 not-prose overflow-x-auto">
        <pre className="text-gray-100 text-sm"><code>{`POST https://build.spinforge.dev/_api/customer/pipelines/auto
Authorization: Bearer sfc_…
{ "url": "https://github.com/acme/app", "domain": "app.acme.dev",
  "createApp": true, "mode": "deploy" }

# Zip source: POST the archive as multipart to /_api/customer/builds`}</code></pre>
      </div>

      <h3 className="text-xl font-semibold text-gray-900 mb-2">3. Watch the build</h3>
      <p className="text-gray-600 mb-3">
        Poll the build record until <code>status</code> is terminal. On failure, the <code>error</code>
        field carries the real reason (the npm/vite/build error), and the full log is on the stage.
      </p>
      <div className="bg-gray-900 rounded-lg p-4 mb-6 not-prose overflow-x-auto">
        <pre className="text-gray-100 text-sm"><code>{`GET https://build.spinforge.dev/_api/customer/builds/{id}
    → { "status": "failed", "stages": [ { "id": "build",
        "error": "[vite]: Rollup failed to resolve import \\"/src/main.jsx\\"…" } ] }

# Full build output:
GET .../builds/{id}/stages/{stageId}          # → { log: [ … ], events: [ … ] }
GET .../builds/{id}/stream?access_token=…     # live (SSE)`}</code></pre>
      </div>

      <h3 className="text-xl font-semibold text-gray-900 mb-2">4. Attach domains</h3>
      <p className="text-gray-600 mb-6">
        Send the full desired alias set to <code>PUT /_api/customer/sites/{`{domain}`}</code>. An alias
        hostname belongs to <strong>exactly one</strong> app — claiming one that&apos;s taken returns
        <code>409</code> and writes nothing. No rebuild or redeploy is needed; TLS is auto-issued.
      </p>

      <h3 className="text-xl font-semibold text-gray-900 mb-2">5. Delete the whole project</h3>
      <p className="text-gray-600 mb-3">
        One call by domain removes hosting, pipelines, builds, artifacts, images, and the app&apos;s
        aliases. Then delete the <code>provisionedDomain</code> from step 1.
      </p>
      <div className="bg-gray-900 rounded-lg p-4 mb-8 not-prose overflow-x-auto">
        <pre className="text-gray-100 text-sm"><code>{`DELETE https://build.spinforge.dev/_api/customer/apps/by-domain/{domain}
DELETE https://api.spinforge.dev/_api/customer/sites/{provisionedDomain}`}</code></pre>
      </div>

      <h2 className="text-2xl font-bold text-gray-900 mb-4">Common mistakes</h2>
      <p className="text-gray-600 mb-4">The failure modes we see most often — all avoidable:</p>
      <div className="space-y-3 not-prose mb-8">
        {[
          ["Hard-coding the build type", "Don't declare a project static or container — SpinForge detects it from the code at build time and overrides a wrong declaration. Just send the source."],
          ["Not tracking provisionedDomain", "The auto-provisioned hostname from partner auth is returned in the response. Store it and delete it on teardown, or it lingers as an orphan."],
          ["Reading only the top-level status", "A failed build's real reason is in the stage error field and the stage log — not just \"build failed\". Surface stages[].error to your users."],
          ["Shipping an app that doesn't build", "SpinForge runs your project's real build (e.g. vite build). If the scaffold is broken — e.g. index.html imports /src/main.jsx but the file isn't there — the build fails. Make sure the app builds locally first."],
          ["Swallowing 4xx as success", "POST /sites requires a type; a 400 means the request was malformed, not \"already exists\". A 409 on an alias means it's taken — don't retry the write."],
        ].map(([t, d]) => (
          <div key={t} className="bg-white border border-gray-200 rounded-lg p-4 flex items-start">
            <AlertTriangle className="h-5 w-5 text-amber-500 mr-3 mt-0.5 flex-shrink-0" />
            <div>
              <div className="font-semibold text-gray-900">{t}</div>
              <div className="text-sm text-gray-600">{d}</div>
            </div>
          </div>
        ))}
      </div>

      <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-6 not-prose">
        <div className="flex items-center mb-2">
          <CheckCircle2 className="h-5 w-5 text-indigo-700 mr-2" />
          <h3 className="font-semibold text-indigo-900 mb-0">Do it this way and it just works</h3>
        </div>
        <p className="text-sm text-indigo-900 mb-2">
          Token → source → poll → domains → delete, and let SpinForge decide the build type. Full
          endpoint reference on the Deploy &amp; Builds API page.
        </p>
        <Link href="/docs/api/deploy" className="text-indigo-700 underline text-sm inline-flex items-center">
          Deploy &amp; Builds API <ArrowRight className="h-3 w-3 ml-1" />
        </Link>
      </div>
    </div>
  );
}
