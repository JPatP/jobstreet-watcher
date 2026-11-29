import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';
import 'dotenv/config';

chromium.use(StealthPlugin());

const SEEN_FILE = path.join(__dirname, 'seen-jobs.json');

// ============================================================================
// SINGLE SOURCE OF TRUTH CONFIGURATION
// ============================================================================
// Change MIN_SALARY here (or set MIN_SALARY in .env / GitHub Variables)
// and all search URLs, email subjects, and fallback labels update automatically.
const MIN_SALARY = Number(process.env.MIN_SALARY) || 60000;
const SALARY_SHORT_LABEL = `₱${Math.round(MIN_SALARY / 1000)}k`; // e.g. 60000 -> "₱60k", 80000 -> "₱80k"

// TEST / PRODUCTION SWITCH (Comment / Uncomment one block)
// [TEST MODE: up to 2 days ago]
// const MAX_AGE_HOURS = 48;
// const MAX_CONSECUTIVE_NON_MATCH = 10;

// [PRODUCTION MODE: under 1 hour]
const MAX_AGE_HOURS = 1;
const MAX_CONSECUTIVE_NON_MATCH = 3;
// ============================================================================

/**
 * Helper to construct a JobStreet PH search URL using the shared MIN_SALARY.
 */
function buildSearchUrl(slug: string): string {
  const url = new URL(`https://ph.jobstreet.com/${slug}`);
  url.searchParams.set('salaryrange', `${MIN_SALARY}-`);
  url.searchParams.set('salarytype', 'monthly');
  url.searchParams.set('sortmode', 'ListedDate');
  return url.toString();
}

const SEARCHES = [
  { tag: 'Playwright', url: buildSearchUrl('playwright-jobs') },
  { tag: 'JLPT N2', url: buildSearchUrl('jlpt-n2-jobs') },
  { tag: 'ISTQB', url: buildSearchUrl('istqb-jobs') },
];

interface JobMatch {
  id: string;
  tag: string;
  title: string;
  company: string;
  salary: string;
  postedText: string;
  url: string;
}

function loadSeenJobs(): Set<string> {
  if (!fs.existsSync(SEEN_FILE)) return new Set();
  return new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf-8')));
}

function saveSeenJobs(seen: Set<string>) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify([...seen], null, 2));
}

function isWithinMaxAge(dateText: string, maxHours: number): boolean {
  const clean = dateText.toLowerCase().trim();
  if (!clean) return false;
  if (clean.includes('just')) return true;

  const maxMinutes = maxHours * 60;

  const minMatch = clean.match(/\b(\d+)\s*(m|min|mins|minute|minutes)\b/);
  if (minMatch) return parseInt(minMatch[1], 10) <= maxMinutes;

  const hourMatch = clean.match(/\b(\d+)\s*(h|hr|hrs|hour|hours)\b/);
  if (hourMatch) return parseInt(hourMatch[1], 10) <= maxHours;

  const dayMatch = clean.match(/\b(\d+)\s*(d|day|days)\b/);
  if (dayMatch) return parseInt(dayMatch[1], 10) * 24 <= maxHours;

  return false;
}

async function sendEmail(jobs: JobMatch[]) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  const windowLabel =
    MAX_AGE_HOURS === 1 ? '<1h' : `≤${MAX_AGE_HOURS / 24}d (${MAX_AGE_HOURS}h)`;

  const tagSummary = SEARCHES.map((s) => s.tag).join(' / ');

  const htmlList = jobs
    .map(
      (j) => `
      <div style="margin-bottom: 16px; padding: 12px; border: 1px solid #ddd; border-radius: 6px;">
        <span style="display: inline-block; padding: 2px 8px; font-size: 12px; font-weight: bold; background: #eef2ff; color: #3730a3; border-radius: 4px; margin-bottom: 6px;">
          ${j.tag}
        </span>
        <h3 style="margin: 0 0 4px 0;"><a href="${j.url}">${j.title}</a></h3>
        <p style="margin: 0; color: #555;"><strong>${j.company}</strong> • ${j.salary}</p>
        <p style="margin: 4px 0 0 0; color: #0a7b3e;"><strong>Posted:</strong> ${j.postedText}</p>
      </div>`
    )
    .join('');

  await transporter.sendMail({
    from: `"JobStreet Watcher" <${process.env.EMAIL_USER}>`,
    to: process.env.EMAIL_TO,
    subject: `[JobStreet] ⚡ ${windowLabel} Fresh Job(s) ≥ ${SALARY_SHORT_LABEL} (${tagSummary})`,
    html: `<h2>Matches (${windowLabel} • Min ${SALARY_SHORT_LABEL}/mo)</h2>${htmlList}`,
  });
}

async function run() {
  const seenJobs = loadSeenJobs();
  const newMatches: JobMatch[] = [];

  const isCI = process.env.CI === 'true';
  const browser = await chromium.launch({
    headless: !isCI,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    locale: 'en-PH',
    timezoneId: 'Asia/Manila',
  });

  const page = await context.newPage();

  try {
    for (const search of SEARCHES) {
      console.log(
        `Scanning [${search.tag}] (min ${SALARY_SHORT_LABEL}, max ${MAX_AGE_HOURS}h)...`
      );
      await page.goto(search.url, { waitUntil: 'domcontentloaded', timeout: 45000 });

      // Give Cloudflare JS challenge up to ~15s to auto-resolve if triggered
      for (let attempt = 0; attempt < 5; attempt++) {
        const title = await page.title();
        if (!title.toLowerCase().includes('just a moment')) break;
        console.log(`Cloudflare check detected for [${search.tag}], waiting... (${attempt + 1}/5)`);
        await page.waitForTimeout(3000);
      }

      const cardSelector =
        'article[data-card-type="JobCard"], article[data-testid="job-card"], article';
      const hasCards = await page
        .waitForSelector(cardSelector, { timeout: 15000 })
        .then(() => true)
        .catch(() => false);

      if (!hasCards) {
        const bodyLen = await page.evaluate(() => document.body.innerText.trim().length);
        const title = await page.title();
        console.log(
          `No job cards found for [${search.tag}]. Title="${title}", bodyTextLength=${bodyLen}`
        );
        continue;
      }

      const cards = page.locator(cardSelector);
      const count = await cards.count();
      console.log(`Found ${count} candidate card(s) for [${search.tag}].`);
      let consecutiveNonMatch = 0;

      for (let i = 0; i < count; i++) {
        const card = cards.nth(i);

        const dateLocator = card.locator('[data-automation="jobListingDate"]').first();
        const postedText =
          (await dateLocator.textContent().catch(() => ''))?.trim() ||
          (await card.innerText().catch(() => ''));

        if (!isWithinMaxAge(postedText, MAX_AGE_HOURS)) {
          consecutiveNonMatch++;
          if (consecutiveNonMatch >= MAX_CONSECUTIVE_NON_MATCH) break;
          continue;
        }

        consecutiveNonMatch = 0;

        const titleEl = card
          .locator('[data-automation="jobTitle"], a[data-automation="jobTitle"], h3 a, a[href*="/job/"]')
          .first();
        const title =
          (await titleEl.textContent().catch(() => ''))?.trim() || `${search.tag} Role`;
        const href = (await titleEl.getAttribute('href').catch(() => '')) || '';
        const url = href.startsWith('http') ? href : `https://ph.jobstreet.com${href}`;

        const attrId = (await card.getAttribute('data-job-id').catch(() => ''))?.trim();
        const urlMatch = url.match(/(\d{6,})/);
        const jobId = attrId || (urlMatch ? urlMatch[1] : url);

        if (!jobId || seenJobs.has(jobId)) continue;

        const company =
          (
            await card
              .locator('[data-automation="jobCompany"]')
              .first()
              .textContent()
              .catch(() => '')
          )?.trim() || 'Unknown Company';
        const salary =
          (
            await card
              .locator('[data-automation="jobSalary"]')
              .first()
              .textContent()
              .catch(() => '')
          )?.trim() || `${SALARY_SHORT_LABEL}+ Monthly (Filtered)`;

        seenJobs.add(jobId);
        newMatches.push({ id: jobId, tag: search.tag, title, company, salary, postedText, url });
      }
    }

    if (newMatches.length > 0) {
      await sendEmail(newMatches);
      saveSeenJobs(seenJobs);
      console.log(`Sent email for ${newMatches.length} new job(s) within ${MAX_AGE_HOURS}h.`);
    } else {
      console.log(
        `[${new Date().toLocaleTimeString()}] No new jobs within ${MAX_AGE_HOURS}h found across all searches.`
      );
    }
  } finally {
    await browser.close();
  }
}

run().catch(console.error);