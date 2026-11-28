import { chromium } from 'playwright';
import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';
import 'dotenv/config';

const SEEN_FILE = path.join(__dirname, 'seen-jobs.json');

const SEARCHES = [
  {
    tag: 'Playwright',
    url: 'https://ph.jobstreet.com/playwright-jobs?salaryrange=80000-&salarytype=monthly&sortmode=ListedDate',
  },
  {
    tag: 'JLPT N2',
    url: 'https://ph.jobstreet.com/jlpt-n2-jobs?salaryrange=80000-&salarytype=monthly&sortmode=ListedDate',
  },
  {
    tag: 'ISTQB',
    url: 'https://ph.jobstreet.com/istqb-jobs?salaryrange=80000-&salarytype=monthly&sortmode=ListedDate',
  },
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

function isUnder1Hour(dateText: string): boolean {
  const clean = dateText.toLowerCase().trim();
  if (!clean) return false;

  if (
    /\b\d+\s*(h|hr|hrs|hour|hours)\b/.test(clean) ||
    /\b(day|days|d ago|week|weeks|w ago|month|months|yesterday)\b/.test(clean)
  ) {
    return false;
  }

  return (
    clean.includes('just') ||
    /\b\d+\s*(m|min|mins|minute|minutes)\b/.test(clean)
  );
}

async function sendEmail(jobs: JobMatch[]) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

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
    subject: `[JobStreet] ⚡ <1h Fresh Job(s) ≥ ₱80k (Playwright / JLPT N2 / ISTQB)`,
    html: `<h2>New Matches (&lt; 1h)</h2>${htmlList}`,
  });
}

async function run() {
  const seenJobs = loadSeenJobs();
  const newMatches: JobMatch[] = [];

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });

  try {
    for (const search of SEARCHES) {
      console.log(`Scanning [${search.tag}]...`);
      await page.goto(search.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

      const hasCards = await page
        .waitForSelector('article[data-card-type="JobCard"]', { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

      if (!hasCards) {
        console.log(`No job cards found for [${search.tag}].`);
        continue;
      }

      const cards = page.locator('article[data-card-type="JobCard"]');
      const count = await cards.count();
      let consecutiveNonMatch = 0;

      for (let i = 0; i < count; i++) {
        const card = cards.nth(i);

        const dateLocator = card.locator('[data-automation="jobListingDate"]');
        const postedText = (await dateLocator.textContent())?.trim() || '';

        if (!isUnder1Hour(postedText)) {
          consecutiveNonMatch++;
          if (consecutiveNonMatch >= 3) break;
          continue;
        }

        consecutiveNonMatch = 0;

        const titleEl = card.locator('[data-automation="jobTitle"]');
        const title = (await titleEl.textContent())?.trim() || `${search.tag} Role`;
        const href = (await titleEl.getAttribute('href')) || '';
        const url = href.startsWith('http') ? href : `https://ph.jobstreet.com${href}`;

        const attrId = (await card.getAttribute('data-job-id'))?.trim();
        const urlMatch = url.match(/(\d{6,})/);
        const jobId = attrId || (urlMatch ? urlMatch[1] : url);

        if (!jobId || seenJobs.has(jobId)) continue;

        const company =
          (await card.locator('[data-automation="jobCompany"]').textContent())?.trim() ||
          'Unknown Company';
        const salary =
          (await card.locator('[data-automation="jobSalary"]').textContent().catch(() => null))?.trim() ||
          '₱80k+ Monthly (Filtered)';

        seenJobs.add(jobId);
        newMatches.push({ id: jobId, tag: search.tag, title, company, salary, postedText, url });
      }
    }

    if (newMatches.length > 0) {
      await sendEmail(newMatches);
      saveSeenJobs(seenJobs);
      console.log(`Sent email for ${newMatches.length} new <1h job(s).`);
    } else {
      console.log(`[${new Date().toLocaleTimeString()}] No new <1h jobs found across all searches.`);
    }
  } finally {
    await browser.close();
  }
}

run().catch(console.error);