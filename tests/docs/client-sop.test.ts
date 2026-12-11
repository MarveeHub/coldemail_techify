import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const SOURCE = resolve("docs/client-setup.md");
const PUBLISHED = resolve("docs/client-setup.html");
const MANIFEST = resolve("docs/screenshots/capture-manifest.json");

const source = () => readFile(SOURCE, "utf8");

describe("the standalone client setup guide", () => {
  it("matches its source", async () => {
    await expect(run("node", ["scripts/docs/build-sop.ts", "--check"])).resolves.toBeDefined();
  }, 60_000);

  it("publishes one Markdown source and one standalone HTML page", async () => {
    const files = (await readdir(resolve("docs")))
      .filter((name) => /^client-setup\.(md|html)$/.test(name))
      .sort();
    expect(files).toEqual(["client-setup.html", "client-setup.md"]);
  });

  it("provides the five planned task tabs", async () => {
    const html = await readFile(PUBLISHED, "utf8");
    for (const label of ["GitHub", "Coding IDE", "Connect tools", "Build campaign", "Help"]) {
      expect(html).toContain(label);
    }
    expect([...html.matchAll(/role="tabpanel"/g)]).toHaveLength(5);
    expect([...html.matchAll(/class="stepnav"/g)]).toHaveLength(5);
  });

  it("keeps every internal anchor valid", async () => {
    const html = await readFile(PUBLISHED, "utf8");
    const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
    const targets = [...html.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
    expect(targets.length).toBeGreaterThanOrEqual(5);
    expect(targets.filter((target) => !ids.has(target))).toEqual([]);
  });
});

describe("the client path is graphical and explicit", () => {
  it("does not require GitHub Desktop or client-authored Git commands", async () => {
    const text = await source();
    expect(text).not.toContain("GitHub Desktop");
    expect(text).not.toContain("typed Git commands");
    expect(text).not.toMatch(/open (a |the )?terminal/i);
    expect(text).not.toMatch(/```(?:sh|bash|powershell)/i);
    expect(text).not.toMatch(/\bgit (clone|pull|push|commit)\b/i);
  });

  it("uses direct client actions instead of vague role labels", async () => {
    const text = await source();
    expect(text).not.toContain("You do this");
    expect(text).toContain("opens the Convex authorization page automatically");
    expect(text).toContain("Click **Empty Project**");
    expect(text).toContain("read-only configuration plan");
    expect(text).toContain("Do not click **GitHub Repository**");
    expect(text).toContain("Railway selects **All workspaces and projects** by default");
    expect(text).toContain("persistent Railway CLI access");
    expect(text).toContain("Click **Only select repositories**");
    expect(text).toContain("Do not create the cron job yourself");
    expect(text).toContain("This check creates nothing in Render");
  });

  it("keeps the cover free of redundant audience and exclusion copy", async () => {
    const text = await source();
    const html = await readFile(PUBLISHED, "utf8");
    expect(text).not.toContain("Do one step at a time");
    expect(html).not.toContain("Client-owned system");
    expect(html).not.toContain("Client Confidential");
    expect(html).not.toContain("Prepared for");
    expect(html).not.toContain("You do not need GitHub Desktop");
  });

  it("uses unobstructed screenshot outlines without repeated captions", async () => {
    const text = await source();
    const html = await readFile(PUBLISHED, "utf8");
    expect(text).not.toContain("What you should see");
    expect(html).not.toContain('class="expect"');
    expect(html).toContain('class="shot-mark"');
    expect(html).not.toContain('class="shot-number"');
    expect(html).not.toContain('class="shot-notes"');
    expect(html).not.toContain("<figcaption>");
  });

  it("never stretches small screenshots beyond their natural width", async () => {
    const css = await readFile(resolve("scripts/docs/sop-head.html"), "utf8");

    expect(css).toContain("figure.shot:not(.side-by-side){width:fit-content");
    expect(css).toContain("figure.shot:not(.cropped) img{display:block;width:auto;max-width:100%");
    expect(css).not.toContain("figure.shot img{display:block;width:100%");
  });

  it("keeps the Instantly account screens in a bounded responsive pair", async () => {
    const [stylesText, css] = await Promise.all([
      readFile(resolve("scripts/docs/sop-style.json"), "utf8"),
      readFile(resolve("scripts/docs/sop-head.html"), "utf8"),
    ]);
    const styles = JSON.parse(stylesText) as {
      screenshots: Record<string, { sideBySide?: boolean }>;
    };

    expect(styles.screenshots["instantly-login.png"]?.sideBySide).toBe(true);
    expect(styles.screenshots["instantly-sign-up.png"]?.sideBySide).toBe(true);
    expect(css).toContain("width:min(420px,calc(50% - 12px))");
    expect(css).toContain("margin-left:max(0px,calc((100% - 860px)/2))");
    expect(css).toContain("display:block;width:fit-content;max-width:100%");
  });

  it("keeps the active desktop step visible with the scrollbar on the left", async () => {
    const [css, script] = await Promise.all([
      readFile(resolve("scripts/docs/sop-head.html"), "utf8"),
      readFile(resolve("scripts/docs/sop-tail.html"), "utf8"),
    ]);

    expect(css).toMatch(/\.stepnav\{[^}]*direction:rtl/);
    expect(css).toContain(".stepnav>*{direction:ltr}");
    expect(script).toContain("stepnav.scrollTop -=");
    expect(script).toContain("stepnav.scrollTop +=");
  });

  it("sends explanations to exact Help steps", async () => {
    const text = await source();
    const html = await readFile(PUBLISHED, "utf8");
    const helpLinks = [...text.matchAll(/\[([^\]]*Help[^\]]*)\]\(#(part-5-step-[^)]+)\)/g)];
    expect(helpLinks.length).toBeGreaterThan(0);
    expect(helpLinks.every((match) => match[1]!.split(/\s+/).length <= 10)).toBe(true);
    expect(helpLinks.every((match) => html.includes(`id="${match[2]}"`))).toBe(true);
  });

  it("keeps credentials out of chat and separates local from Render values", async () => {
    const text = await source();
    expect(text).toContain("Keep keys out of chat");
    expect(text).toContain("`.env` holds keys used on your computer");
    expect(text).toContain("Render **Environment Variables** holds keys used by Render");
    expect(text).toContain("They are two different places");
  });

  it("keeps Render and Railway configuration agent-owned and client-readable", async () => {
    const text = await source();
    const render = text.slice(
      text.indexOf("## Step 16. Approve the background job"),
      text.indexOf("## Step 18. Approve the paused Instantly campaign"),
    );

    expect(render).toContain("You do not copy keys into Render");
    expect(render).toContain("Both switches start off");
    expect(render).toContain("Do not create a service in Render yourself");
    expect(render).toContain("You do not copy API keys into Railway");
    expect(render).toContain("securely adds only the values the background sourcing service needs");
    expect(render).not.toContain("| Variable | Initial value or source |");
    expect(render).not.toContain("`CONVEX_DEPLOY_KEY`");
  });

  it("ends tool connection before the business conversation begins", async () => {
    const text = await source();
    const connectTools = text.slice(text.indexOf("# PART 3"), text.indexOf("# PART 4"));
    const build = text.slice(text.indexOf("# PART 4"), text.indexOf("# PART 5"));

    expect(connectTools).toContain("## Step 52. Finish connecting your tools");
    expect(connectTools).toContain("repository and tools are ready");
    expect(connectTools).not.toContain("offer document");
    expect(connectTools).not.toContain("campaign questions");
    expect(connectTools).not.toContain("Build my campaign from this setup");
    expect(build).toContain("Techify exports are supported as HTML, text-based PDF, Markdown, and JSON");
    expect(build).toContain("Each accepted answer saves automatically");
    expect(build).toContain("There is no required command or fixed phrase");
    expect(build).toContain("I want to build my campaign");
  });

  it("shows every separate campaign approval in the client journey", async () => {
    const text = await source();
    const build = text.slice(text.indexOf("# PART 4"), text.indexOf("# PART 5"));

    for (const boundary of [
      "approve the email copy",
      "approve the displayed purchase and possible added tax",
      "Approve the paid lead search",
      "Approve the background job",
      "Approve the paused Instantly campaign",
      "Approve the lead upload",
      "Approve launch separately",
    ]) {
      expect(build).toContain(boundary);
    }
    expect(build).toContain("LAUNCH READINESS: PASS");
    expect(build).toContain("does not purchase anything");
    expect(build).toContain("does not activate the campaign or send email");
  });

  it("requires the Instantly account-creation scope", async () => {
    const text = await source();
    const instantlyKey = text.slice(
      text.indexOf("## Step 11. Create the Instantly key"),
      text.indexOf("## Step 12. Save the Instantly key"),
    );

    expect(instantlyKey).toContain("Select these nine scopes");
    expect(instantlyKey).toContain("`accounts:create`");
    expect(instantlyKey).toContain("`accounts:read`");
    expect(instantlyKey).toContain("`accounts:update`");
    expect(instantlyKey).toContain("`leads:update`");
    expect(instantlyKey).not.toContain("eight scopes");
  });

  it("documents the Instantly plan choice and recurring charge before API setup", async () => {
    const text = await source();
    const billing = text.slice(
      text.indexOf("## Step 8. Open Outbound billing"),
      text.indexOf("## Step 10. Open Instantly API keys"),
    );

    expect(billing).toContain("click **Billing & Usage**");
    expect(billing).toContain("Click the **Outbound** tab");
    expect(billing).toContain("**Growth — $47/month:**");
    expect(billing).toContain("**Hyper Growth — $97/month:**");
    expect(billing).toContain("25,000 uploaded contacts and 125,000 emails per month");
    expect(billing).toContain("**This is a paid step.**");
    expect(billing).toContain("Review Instantly's checkout total");
  });

  it("sizes the Apify plan by monthly lead volume and explains prepaid usage and overage", async () => {
    const text = await source();
    const plan = text.slice(
      text.indexOf("## Step 16. Choose an Apify plan"),
      text.indexOf("## Step 17. Complete Apify billing"),
    );

    expect(plan).toContain("Choose the plan by how many verified leads you want each month");
    expect(plan).toContain("**Starter — $19/month**");
    expect(plan).toContain("**Scale — $199/month**");
    expect(plan).toContain("**Business — $999/month**");
    expect(plan).toContain("the agent shows you its exact maximum charge");
    expect(plan).not.toContain("Techify recommends **Starter**");
    expect(plan).toContain("pay-as-you-go overage only within the usage limit");
    expect(plan).toContain("Unused monthly prepaid usage does not roll over");
  });

  it("explains the Railway trial and makes the Hobby charge explicit", async () => {
    const text = await source();
    expect(text).toContain("one-time **$5 credit**");
    expect(text).toContain("lasts for up to **30 days**");
    expect(text).toContain("create and deploy this project during the trial without adding billing");
    expect(text).toContain("You do not need to add billing yet");
    expect(text).toContain("or the background search stops");
    expect(text).toContain("The Hobby plan has a **$5 monthly minimum**");
    expect(text).toContain("Railway charges $5 when you subscribe");
    expect(text).toContain("Railway charges additional usage above $5");
    expect(text).toContain("Click **Subscribe to Hobby Plan** only when you are ready");
    expect(text).not.toContain("Under **Payment Method**, click **Add card**");

    const billing = text.slice(
      text.indexOf("## Step 35. Set up Railway billing"),
      text.indexOf("## Step 36. Open Render"),
    );
    const actions = [
      "expand **Settings**",
      "Click **Billing**",
      "Click **Unlock** beside **Unlock Hobby plan**",
      "Enter your card details",
      "Click **Subscribe to Hobby Plan**",
    ];
    expect(actions.every((action) => billing.includes(action))).toBe(true);
    const positions = actions.map((action) => billing.indexOf(action));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("explains the Render minimum and that adding a card charges nothing", async () => {
    const text = await source();
    expect(text).toContain("Render has no free plan for background jobs");
    expect(text).toContain("**at least $1 per month**");
    expect(text).toContain("**Adding a card does not charge you.**");

    const billing = text.slice(
      text.indexOf("## Step 39. Add a card in Render"),
      text.indexOf("## Step 40. Create the Render key"),
    );
    const actions = [
      "Click **Billing**",
      "Under **Payment Method**, add your card",
    ];
    expect(actions.every((action) => billing.includes(action))).toBe(true);
    const positions = actions.map((action) => billing.indexOf(action));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("keeps Inbox Insiders payment setup separate from mailbox purchase approval", async () => {
    const text = await source();
    const inbox = text.slice(
      text.indexOf("## Step 22. Open Inbox Insiders"),
      text.indexOf("## Step 29. Open Railway"),
    );

    expect(inbox).toContain("click **Login**");
    expect(inbox).toContain("click **Start your order**");
    expect(inbox).toContain("Click **Settings** on the left sidebar");
    expect(inbox).toContain("Click **Add Payment Method**");
    expect(inbox).toContain("**This does not purchase inboxes.**");
    expect(inbox).toContain("asks one explicit purchase question");
    expect(inbox).toContain("charges this saved card immediately");
    expect(inbox).toContain("The name is only an example");
    expect(inbox).toContain("Inbox Insiders shows the full key once");
  });

});

describe("screenshot work is explicit", () => {
  it("tracks planned and captured screenshots", async () => {
    const manifest = JSON.parse(await readFile(MANIFEST, "utf8")) as {
      screenshots: Array<{ id: string; status: string; shows: string }>;
    };
    expect(manifest.screenshots.length).toBeGreaterThanOrEqual(15);
    expect(new Set(manifest.screenshots.map((entry) => entry.id)).size).toBe(manifest.screenshots.length);
    expect(manifest.screenshots.filter((entry) => entry.status === "captured").length).toBeGreaterThanOrEqual(7);
    expect(manifest.screenshots.some((entry) => entry.status === "planned")).toBe(true);
    expect(manifest.screenshots.every((entry) => entry.shows.length > 20)).toBe(true);
  });

  it("tracks one screenshot for every numbered step", async () => {
    const manifest = JSON.parse(await readFile(MANIFEST, "utf8")) as {
      screenshots: Array<{ tab: string; step: number }>;
    };
    const expected = { start: 5, "coding-ide": 10, campaign: 52, "api-keys": 23, help: 11 };
    for (const [tab, count] of Object.entries(expected)) {
      const steps = manifest.screenshots
        .filter((entry) => entry.tab === tab)
        .map((entry) => entry.step)
        .sort((a, b) => a - b);
      expect(steps).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    }
  });
});

describe("the client export stays free of generated runtime caches", () => {
  it("excludes Python bytecode and cache directories", async () => {
    const exporter = await readFile(resolve("scripts/export-template.mjs"), "utf8");

    expect(exporter).toContain('segments.includes("__pycache__")');
    expect(exporter).toContain('rel.endsWith(".pyc")');
  });
});
