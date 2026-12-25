import type { Severity } from "./triage.ts";

/**
 * SEO & quality rules: one table for the checker (runner/seo.ts) and for triage, so the severity of a finding is decided
 * in one place. Modelled on Lighthouse's SEO audits (is-crawlable, robots-txt, document-title, meta-description,
 * canonical, hreflang, crawlable-anchors, viewport) and Google Search Central:
 * - robots.txt: 4xx = everything may be crawled (not a defect); 5xx = Google stops crawling the site; RFC 9309 matching.
 * - A canonical URL and a sitemap are optional (suggestions when missing); an invalid canonical is a defect.
 * - Several h1 elements are fine; lang is an accessibility rule (axe-core html-has-lang), not repeated here.
 * - Google renders JavaScript: an element missing from the server HTML but present after rendering is a suggestion.
 * - noindex on sign-in, account, cart, checkout or search pages is intended, not a defect.
 * INFO findings are listed as suggestions and never counted as defects.
 */
export interface SeoRule { label: string; severity: Severity; why: string }
export const SEO_RULES: Record<string, SeoRule> = {
  robots_5xx: { label: "robots.txt answers with a server error", severity: "MEDIUM", why: "Google treats a robots.txt that fails with 5xx as \"crawl nothing\" and stops crawling the site" },
  robots_disallow_all: { label: "robots.txt blocks the whole site", severity: "MEDIUM", why: "Disallow: / for every crawler keeps the site out of search results" },
  robots_invalid: { label: "robots.txt has lines crawlers cannot read", severity: "LOW", why: "crawlers ignore invalid lines, so the intended rules may not apply (RFC 9309)" },
  page_blocked: { label: "Page is blocked by robots.txt", severity: "MEDIUM", why: "a linked public page that robots.txt disallows cannot be crawled or ranked" },
  noindex: { label: "Page asks search engines not to index it", severity: "MEDIUM", why: "a public page with noindex (meta robots or X-Robots-Tag) never appears in search results" },
  noindex_private: { label: "Private page is kept out of search results (noindex)", severity: "INFO", why: "intended for sign-in, account, cart, checkout and search pages" },
  title_missing: { label: "Page has no title", severity: "MEDIUM", why: "the title is the search result's headline and the browser tab's name" },
  title_duplicate: { label: "Several pages share the same title", severity: "LOW", why: "search results cannot tell the pages apart" },
  title_js_only: { label: "Title is set only by JavaScript", severity: "INFO", why: "crawlers that do not run JavaScript see no title; Google renders it" },
  title_length: { label: "Title is very short or very long", severity: "INFO", why: "search results show about 50-60 characters; longer titles are cut" },
  description_missing: { label: "Page has no meta description", severity: "LOW", why: "search engines write their own snippet from the page text" },
  description_duplicate: { label: "Several pages share the same meta description", severity: "LOW", why: "identical snippets make the pages look like duplicates" },
  description_js_only: { label: "Meta description is set only by JavaScript", severity: "INFO", why: "crawlers that do not run JavaScript see no description" },
  canonical_invalid: { label: "Canonical URL is invalid", severity: "LOW", why: "a canonical that is relative, conflicting, on another site or pointing every page to the home page misleads search engines" },
  canonical_missing: { label: "Page has no canonical URL", severity: "INFO", why: "optional; it helps when the same content is reachable under several URLs" },
  viewport_missing: { label: "Page has no viewport meta tag", severity: "MEDIUM", why: "without it phones render the desktop layout; Google indexes the mobile version" },
  hreflang_invalid: { label: "Language alternates (hreflang) are invalid", severity: "LOW", why: "an invalid language code or a relative URL makes search engines ignore the alternates" },
  structured_data_invalid: { label: "Structured data (JSON-LD) cannot be parsed", severity: "LOW", why: "rich results need valid JSON-LD" },
  links_not_crawlable: { label: "Links that search engines cannot follow", severity: "LOW", why: "anchors without an href, or with a javascript: href, hide pages from crawlers" },
  sitemap_missing: { label: "No sitemap", severity: "INFO", why: "optional; it helps search engines find every page" },
  sitemap_invalid: { label: "Sitemap is not a valid sitemap", severity: "LOW", why: "a sitemap that is not <urlset> or <sitemapindex> XML is ignored" },
  sitemap_broken: { label: "Sitemap lists pages that do not load", severity: "LOW", why: "search engines are sent to broken or missing pages" },
  h1_missing: { label: "Page has no main heading (h1)", severity: "INFO", why: "a main heading states what the page is about" },
  og_missing: { label: "No Open Graph title or image", severity: "INFO", why: "links shared on social networks and chat apps show no title or picture (Open Graph protocol)" },
  redirect_chain: { label: "Page reached through a chain of redirects", severity: "LOW", why: "each extra hop costs time and crawl budget; link to the final address (Google follows up to 10 hops)" },
  redirect_loop: { label: "Redirect loop", severity: "MEDIUM", why: "the page redirects in a circle: neither visitors nor crawlers can reach it" },
  duplicate_content: { label: "Several pages have the same content", severity: "LOW", why: "search engines pick one of the copies; set a canonical URL or merge the pages" },
};
/** Paths where noindex is intended. */
export const PRIVATE_PATH = /\/(log-?in|sign-?in|sign-?up|register|account|profile|my-?account|cart|basket|checkout|orders?|search|admin|dashboard|password|reset|logout)(\/|$|\?)/i;
