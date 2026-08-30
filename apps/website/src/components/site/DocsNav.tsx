/**
 * SpinForge - AI-Native Zero Configuration Hosting & Application Infrastructure
 * Copyright (c) 2025 Jacob Ajiboye
 *
 * This software is licensed under the MIT License.
 * See the LICENSE file in the root directory for details.
 *
 * Docs sidebar — the in-docs navigation so every documentation page can reach
 * every other. Client component so it can highlight the current page.
 */
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

type Item = { href: string; label: string };
type Group = { title: string; items: Item[] };

const GROUPS: Group[] = [
  {
    title: "Getting started",
    items: [
      { href: "/docs", label: "Overview" },
      { href: "/docs/quick-start", label: "Quickstart" },
      { href: "/docs/concepts/how-it-works", label: "How it works" },
      { href: "/docs/concepts/pre-built-apps", label: "Pre-built apps" },
    ],
  },
  {
    title: "Deploy",
    items: [
      { href: "/docs/deployment/manifest", label: "Deploy from Git" },
      { href: "/docs/deployment/static-sites", label: "Static sites & Zip" },
      { href: "/docs/deployment/containers", label: "Containers" },
      { href: "/docs/pipelines", label: "Build pipelines" },
      { href: "/docs/rollbacks", label: "Rollbacks & previews" },
      { href: "/docs/deployment/custom-domains", label: "Custom domains" },
      { href: "/docs/deployment/env-vars", label: "Environment & secrets" },
      { href: "/docs/deployment/ssl", label: "TLS certificates" },
      { href: "/docs/deployment/proxy", label: "Reverse proxy" },
    ],
  },
  {
    title: "API reference",
    items: [
      { href: "/docs/api", label: "Overview" },
      { href: "/docs/api/deploy", label: "Deploy & Builds" },
      { href: "/docs/api/authentication", label: "Authentication" },
      { href: "/docs/api/sites", label: "Sites" },
      { href: "/docs/api/containers", label: "Containers" },
      { href: "/docs/api/health", label: "Health" },
    ],
  },
  {
    title: "Partners",
    items: [
      { href: "/docs/partners", label: "Partner guide" },
      { href: "/docs/partners/auth", label: "Partner auth" },
    ],
  },
  {
    title: "Help",
    items: [
      { href: "/docs/troubleshooting", label: "Troubleshooting" },
      { href: "/docs/troubleshooting/faq", label: "FAQ" },
    ],
  },
];

export function DocsNav() {
  const path = usePathname();
  return (
    <nav className="docside" aria-label="Documentation">
      {GROUPS.map((g) => (
        <div key={g.title}>
          <div className="grp">{g.title}</div>
          {g.items.map((it) => (
            <Link key={it.href} href={it.href} className={path === it.href ? "on" : ""}>
              {it.label}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}
