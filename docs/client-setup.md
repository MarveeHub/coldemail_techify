# Techify AI Cold Email Setup

# PART 1 — Start here

### How this works (read so you understand)

1. You are going to copy Techify's private template into your own GitHub account. (Part 1, about 10 minutes.)
2. You are going to install a coding app and an AI coding agent. (Part 2, about 20 minutes.)
3. You are going to create five accounts and save their keys in one private file. (Part 3, about 1–2 hours.)
4. You are going to answer questions about your business while the agent builds your campaign. (Part 4, spread over about two weeks, because new inboxes must warm up.)
5. You are going to approve every purchase, every lead search, and the launch yourself.
6. You will be done.

### The idea behind it (1 minute)

The AI agent does the technical work. You make the decisions. Nothing is bought, uploaded or sent until you approve that exact step, and each approval covers only that one step.

Your keys are like passwords. They go in one private file on your computer, never into the chat.

New sending inboxes need about two weeks of warmup before they send cold email. Start Part 4 as soon as your tools are connected, so the warmup runs while you finish everything else.

### Before you start

- ☐ A Windows or Mac computer where you can install apps.
- ☐ A GitHub account. No account? Create one free at [github.com](https://github.com/) first.
- ☐ A paid Claude plan or a paid ChatGPT plan. The coding agent runs on it.
- ☐ A card for the monthly tools in the table below.
- ☐ Your offer document from Techify, if you have one. No document? The agent asks you questions instead.
- ☐ Techify has given your GitHub account access to the template. Send this in your Techify Slack channel, then wait for Techify to confirm:

> **Hi Techify, please give my GitHub account access to the Cold Email Template. My GitHub username is {YOUR GITHUB USERNAME}.**

Legend: {YOUR GITHUB USERNAME} = the name shown when you click your profile picture on github.com.

> **Stop if any box is unchecked.** Fix it first. You cannot open the template in Step 3 until Techify gives your account access.

### What it costs

These are the smallest plans, before tax. Prices can change. You approve each charge on the provider's own checkout screen.

| Tool | What it does | Smallest plan |
| --- | --- | --- |
| Instantly | Sends your emails and warms up your inboxes | $47/month |
| Apify | Finds and checks your leads | $19/month, used up by lead searches |
| Inbox Insiders | Sets up your sending domains and inboxes | About $22.50 the first time, then about $10.50/month |
| Railway or Render | Runs the lead search every hour in the background | Railway $5/month, or Render from $1/month |
| Convex | Stores your leads and campaign records | No charge for this setup |

Expect about **$95 the first month** and about **$80 a month** after that, plus your Claude or ChatGPT plan. Part 3 has the full price details.

### Keep a note

Open a note on your computer. Write down these four things as you go:

1. Your GitHub repository name (Part 1, Step 4).
2. Which background service you set up: Railway or Render (Part 3).
3. Your campaign database name (Part 3, Step 51).
4. The maximum charge you approve for each lead search (Part 4, Step 14).

Never write your keys in this note. Keys go only in the `.env` file.

## Step 1. Open GitHub

1. Open [github.com](https://github.com/).
2. Click **Sign in**.

![Click Sign in on the GitHub home page](screenshots/github-home.png)

## Step 2. Sign in to GitHub

1. Type your email or GitHub name.
2. Type your password.
3. Click **Sign in**.

![Type your GitHub login details, then click Sign in](screenshots/github-sign-in.png)

## Step 3. Open and use the Techify template

You sent Techify your GitHub username in **Before you start**. Techify gives that account read access so you can open and copy the private template. If the page below says **404** or **not found**, Techify has not given access yet. Ask in your Techify Slack channel, then try again.

Open [Techify AI Cold Email Template](https://github.com/Techify-AI/Cold-Email-Template).

Click **Use this template**.

![Click Use this template](screenshots/github-use-template.png)

## Step 4. Create your private repository

1. Under **Owner**, select your GitHub account.
2. Under **Repository name**, type a repository name.
3. Under **Choose visibility**, select **Private**.
4. Click **Create repository**.

![Create your private repository](screenshots/github-create-repository.png)

Upon creating it, here is what you are looking for:

- ☐ The page shows your repository with a **Private** label next to its name.
- ☐ You wrote the repository name in your note.

## Step 5. Choose your IDE

Choose **Antigravity IDE** or **VS Code**. Then click the **Coding IDE** tab at the top of this guide.

Not sure which one? Choose **VS Code**.

![Click the Coding IDE tab at the top of this guide](screenshots/sop-coding-ide-tab.png)

# PART 2 — Coding IDE

Both IDEs follow the same setup. Choose either one.

## Step 1. Download your IDE

For **Antigravity IDE**, open [antigravity.google](https://antigravity.google/) and click **Download for Windows** or **Download**.

![Download Google Antigravity](screenshots/antigravity-home.png)

For **VS Code**, open [code.visualstudio.com](https://code.visualstudio.com/) and click **Download for Windows** or **Download**.

![Download Visual Studio Code](screenshots/vscode-home.png)

## Step 2. Install your IDE

For **Antigravity IDE**, scroll to **Antigravity IDE (Standalone)**. Choose the download for your computer, then install and open it.

![Download Antigravity IDE](screenshots/antigravity-ide-download.png)

For **VS Code**, choose your system, then download and install it.

![Choose your Visual Studio Code download](screenshots/vscode-download-options.png)

## Step 3. Check your IDE

For **Antigravity IDE**, this is the ready screen:

![Antigravity IDE ready screen](screenshots/antigravity-ready.png)

For **VS Code**, this is the ready screen:

![Visual Studio Code ready screen](screenshots/vscode-ready.png)

## Step 4. Open or clone your repository

For **Antigravity IDE**:

- If the repository is already on your computer, click **Open Folder**, choose it, then skip to [Step 9](#part-2-step-9-install-a-coding-agent).
- Otherwise, click **Clone Repository**, then continue to [Step 5](#part-2-step-5-connect-github-and-clone-the-repository).

![Choose Open Folder or Clone Repository in Antigravity IDE](screenshots/antigravity-open-or-clone.png)

For **VS Code**:

- If the repository is already on your computer, click **File**, then **Open Folder**. Choose it, then skip to [Step 9](#part-2-step-9-install-a-coding-agent).

![Open a folder in Visual Studio Code](screenshots/vscode-open-folder.png)

- Otherwise, click the third icon on the left, then **Clone Repository**. Continue to [Step 5](#part-2-step-5-connect-github-and-clone-the-repository).

![Open Source Control in Visual Studio Code](screenshots/vscode-source-control.png)

## Step 5. Connect GitHub and clone the repository

1. Click **Clone from GitHub**. This screen is the same in both IDEs.

![Clone from GitHub](screenshots/vscode-clone-github.png)

2. Click **Allow**.

![Allow Antigravity IDE to use GitHub](screenshots/antigravity-github-allow.png)

3. Click **Copy & Continue to GitHub**.

![Copy the GitHub code and continue](screenshots/antigravity-github-code.png)

4. Paste the code into GitHub. Click **Continue**.

![Enter the code in GitHub](screenshots/antigravity-github-authorize.png)

## Step 6. Choose your repository

Click the private repository you created in Part 1.

![Choose your private repository](screenshots/antigravity-select-repository.png)

## Step 7. Choose the project folder

Choose where to save the project. Click **Select as Repository Destination**.

![Choose the repository destination](screenshots/antigravity-select-destination.png)

## Step 8. Open the project

1. Click **Open**.

![Open the cloned repository](screenshots/antigravity-open-repository.png)

2. Click **Yes, I trust the authors**.

![Trust the repository authors](screenshots/antigravity-trust-authors.png)

## Step 9. Install a coding agent

The extension marketplace looks the same in both IDEs. This guide shows **Claude Code**. You can use **Codex** or another coding agent that can read and edit the project and run its setup commands.

Which agent to install:

- You pay for Claude → install **Claude Code**.
- You pay for ChatGPT → install **Codex**.
- You pay for both → install **Claude Code**. The pictures in this guide show it.

1. Click the **Extensions** icon on the left sidebar in your IDE.

![Open Extensions](screenshots/antigravity-extensions.png)

2. Search for `Claude Code` and install the result made by **Anthropic**.

![Install Claude Code](screenshots/antigravity-install-claude.png)

3. Or search for `Codex OpenAI` and install the result made by **OpenAI**.

![Install Codex](screenshots/antigravity-install-codex.png)

## Step 10. Open and sign in to your coding agent

Use the coding agent included with your subscription.

For **Claude Code**:

1. Click the Claude Code icon on the left sidebar.
2. Click **New session** if the chat does not open.

![Click New session in Claude Code](screenshots/antigravity-claude-new-session.png)

3. If Claude asks you to sign in, click **Claude.ai Subscription** and finish the browser authorization.

![Sign in to Claude Code](screenshots/antigravity-claude-sign-in.png)

For **Codex**:

1. Click the Codex icon in the top-right corner.

![Open the Codex panel](screenshots/antigravity-agent-icons.png)

2. Click **Sign in with ChatGPT**.

![Sign in to Codex](screenshots/antigravity-codex-sign-in.png)

3. Finish signing in in your browser. Then return to your IDE.
4. Open the Codex panel on the right and type your message in the text field at the bottom-right.

![Type in the Codex panel](screenshots/antigravity-codex-panel.png)

Upon signing in, here is what you are looking for:

- ☐ The agent's chat box is open beside your project.
- ☐ The file list on the left shows your project's folders, such as `docs` and `scripts`.

**Next Steps:** Click the **Connect tools** tab at the top of this guide.

# PART 3 — Connect your tools

These are the current planning prices for the paid services in this guide. Prices can change. Review the final amount on each provider's checkout screen before you approve a purchase.

| Service | Planning price | What controls the final cost |
| --- | --- | --- |
| [Instantly](https://instantly.ai/pricing) | Growth: **$47/month**. Hyper Growth: **$97/month**. | Choose from the expected contact and email volume. |
| [Apify](https://apify.com/pricing) | Starter: **$19/month**. Scale: **$199/month**. Business: **$999/month**. Each plan includes its price as monthly usage. | How many leads you want each month. In Techify's test campaign, a verified lead cost about **3¢**, so Starter's $19 covered about 600 leads. Your cost depends on your audience. Usage above the included amount is pay-as-you-go, up to the usage limit you set in Apify. |
| [Railway](https://railway.com/pricing) | Hobby: **$5 monthly minimum**, including the first $5 of monthly usage. | Railway charges additional usage above $5. |
| [Render](https://render.com/pricing) | Cron job: **$1 monthly minimum**, billed by the second while it runs. | How long the hourly lead search runs each month. |
| [Inbox Insiders](https://inboxinsiders.io/) | The configured API requires **3 mailboxes per domain**. Its current API price is **$3.50 per mailbox/month**, no API mailbox setup fee, and approximately **$12 per new `.com` domain**: about **$22.50 initially before tax**, then **$10.50/month**. | The live domain price and any tax control the final charge. Other Inbox Insiders order paths can have different setup fees. Not needed if you use your own inboxes already connected to Instantly. |

Creating an account or saving an API key does not approve a subscription, mailbox purchase, lead search, or email sending.

> **You can stop and come back anytime.** Your progress is saved in the project. Open the same project folder in your IDE, open your coding agent, continue the old conversation or start a new one, and ask what to do next.

[How do I come back later? Open Help.](#part-5-step-6-how-do-i-come-back-to-my-work-later)

[Something not working? Open Help.](#part-5-step-9-what-if-something-is-not-working)

## Step 1. Start connecting your tools

Open a new session in your coding agent. Paste this message:

> **Hi! Can you help me connect my tools and prepare this project?**

The agent reads the project instructions, prepares your computer, and creates the private credential file. Campaign building starts later in Part 4.

![Send the setup request and let the agent prepare the project](screenshots/agent-setup-start.png)

## Step 2. Wait while the agent prepares the project

The agent checks Node.js and the project files. If something is missing, the agent installs it.

The agent handles the installation. You do not type installation commands.

The agent then gives you links for [Instantly](https://instantly.ai/), [Apify](https://apify.com/), [Inbox Insiders](https://inboxinsiders.io/), [Railway](https://railway.com/) or [Render](https://render.com/), and [Convex](https://www.convex.dev/). It tells you to create the accounts and keys in this Part 3 order so nothing is missed. If your own outreach inboxes are already connected to Instantly, you skip Inbox Insiders.

The agent waits while you follow the guide. It does not ask you to paste a key into the conversation.

Wait until the agent says the private `.env` file is ready.

![Follow the account links after the agent creates the private credential file](screenshots/agent-account-setup.png)

## Step 3. Open the credential file

Click `.env` in the file list. The agent may also open it for you. Keep it open.

> **Keep keys out of chat.** When this guide tells you to copy a key, paste it only into the `.env` file.

![Open the private .env file in the Explorer and keep it open](screenshots/env-open.png)

[What is the `.env` file? Open Help.](#part-5-step-1-what-is-the-env-file)

[What is an API key? Open Help.](#part-5-step-2-what-is-an-api-key)

## Step 4. Open Instantly

Open [Instantly](https://instantly.ai/).

- If you have an account, click **Login**.
- If you need an account, click **Get Started**.

![Open Instantly and choose Login or Get Started](screenshots/instantly-home.png)

## Step 5. Sign in or create an Instantly account

If you have an account, sign in with Google, Apple, or your email and password. If you do not have an account, click **Sign Up**, choose the same sign-in options or enter your email, accept the terms, and click **Join Now**.

![Sign in to Instantly](screenshots/instantly-login.png)
![Create an Instantly account](screenshots/instantly-sign-up.png)

## Step 6. Finish the Instantly onboarding

Instantly can analyze your website after you create an account. Wait until Instantly opens your workspace.

![Wait while Instantly prepares the workspace](screenshots/instantly-onboarding.png)

## Step 7. Open Instantly settings

Click your profile icon in the bottom-left corner. Click **Settings**.

![Open Instantly settings](screenshots/instantly-settings-menu.png)

## Step 8. Open Outbound billing

1. In **Settings**, click **Billing & Usage**.
2. Click the **Outbound** tab.

![Open Billing and Usage, then select Outbound](screenshots/instantly-billing-usage.png)

## Step 9. Choose an Instantly plan

Choose the plan that fits the number of contacts you expect to keep in campaigns and the number of emails you expect to send each month.

- **Growth — $47/month:** 1,000 uploaded contacts and 5,000 emails per month.
- **Hyper Growth — $97/month:** 25,000 uploaded contacts and 125,000 emails per month. Choose this when the campaign needs the higher limits.

Rule: fewer than 1,000 contacts at a time, or not sure → choose **Growth**. More than 1,000 → choose **Hyper Growth**. You can upgrade later.

Click **Upgrade** under the plan you selected. Review Instantly's checkout total before you confirm the recurring subscription.

> **This is a paid step.** The plan renews until you cancel it. Uploaded contacts count against the plan while they remain in campaigns, including paused campaigns.

![Compare the Instantly Outbound plans and click Upgrade](screenshots/instantly-outbound-plans.png)

## Step 10. Open Instantly API keys

1. Click **Integrations**.
2. Click **API Keys**.
3. Keep **Version 2** selected.
4. Click **Create API Key**.

![Open Version 2 API Keys and click Create API Key](screenshots/instantly-api-keys.png)

## Step 11. Create the Instantly key

1. Enter a clear key name, such as `cold-email`.
2. Select these nine scopes:

   - `accounts:create`
   - `accounts:read`
   - `accounts:update`
   - `campaigns:read`
   - `campaigns:create`
   - `campaigns:update`
   - `leads:create`
   - `leads:read`
   - `leads:update`

3. Click **Create**.

Do not select `all:all`. The nine scopes above give the campaign only the access it needs. The `accounts:update` scope lets the agent switch on warmup for the purchased mailboxes only after you approve that action. The `leads:update` scope lets the agent correct a lead already uploaded to the paused campaign, such as a blank or wrong first name.

Instantly does not let you change a key's scopes after you create it. Check all nine before you click **Create**.

![Name the key, select the nine required scopes, and click Create](screenshots/instantly-create-api-key.png)

## Step 12. Save the Instantly key

1. Click the copy icon beside the new key. Instantly shows the complete key only once.
2. Paste it after `INSTANTLY_API_KEY=` in `.env`.
3. Save the file.
4. Return to Instantly and click **Close**. The new key appears under **API Keys** with the nine scopes.

![Copy the new Instantly key before closing the dialog](screenshots/instantly-copy-api-key.png)

![Confirm that the cold-email key has all nine required scopes](screenshots/instantly-api-key-created.png)

## Step 13. Open Apify

Open [Apify](https://apify.com/). Click **Log in** if you have an account, or **Get started** if you need one.

![Open Apify and choose Log in or Get started](screenshots/apify-home.png)

## Step 14. Sign in or create an Apify account

Sign in with Google, GitHub, or your email. If you do not have an account, click **Sign up** and create one with your preferred method.

![Sign in to Apify or click Sign up](screenshots/apify-login.png)

## Step 15. Open the Apify billing options

After signing in, Apify opens the dashboard. A new account includes **$5 in free credits**.

![Find Upgrade to Starter on the Apify dashboard](screenshots/apify-dashboard.png)

The lead search needs a paid Apify plan. On the free plan, Apify runs the lead finder only from the Apify website, and refuses the searches the agent starts.

Click **Upgrade to Starter** at the bottom of the left sidebar. This opens every plan, not only Starter.

![Click Upgrade to Starter](screenshots/apify-upgrade.png)

## Step 16. Choose an Apify plan

Choose the plan by how many verified leads you want each month. Each paid plan includes its price as prepaid usage each month, and lead searches use that credit. Before every paid search, the agent shows you its exact maximum charge.

**Starter — $19/month** suits a first campaign or a small, steady one. If you expect thousands of new leads each month, for example to fill Instantly's **Hyper Growth** plan, choose **Scale — $199/month** or **Business — $999/month**. Larger plans also get Apify Store discounts, which lower the lead finder's price per lead.

Rule: your first campaign, or not sure → choose Starter. Thousands of new leads every month → choose Scale. You can upgrade later.

Click **Choose plan** under the plan you selected. Choosing a plan starts the purchase flow. Review the current price before continuing.

After the prepaid usage is consumed, Apify can charge pay-as-you-go overage only within the usage limit configured in your account. Keep that limit at an amount you are prepared to spend. Unused monthly prepaid usage does not roll over.

![Choose an Apify plan](screenshots/apify-plans.png)

## Step 17. Complete Apify billing

1. Enter your billing name and address. Add company and tax details if needed.
2. Click **Save & continue**.

![Enter the Apify billing details](screenshots/apify-billing-details.png)

3. Choose **Card** or **PayPal**.

![Choose the Apify payment method](screenshots/apify-payment-method.png)

4. Review the price and complete the purchase only when it is correct.

This step can charge your selected payment method and activate recurring billing under the plan terms shown by Apify.

## Step 18. Choose an Apify API token

1. Click **Settings** in the left sidebar.
2. Click **API & Integrations**.
3. Apify creates a default token during sign-up. Use that token. It works for this system.

Rule: use the default token → skip Step 19 and go to Step 20. Only if you want a separate token, click **Create a new token** and do Step 19.

![Open API and Integrations and choose the default or a separate token](screenshots/apify-api-integrations.png)

## Step 19. Create a separate Apify token (optional)

If you chose **Create a new token**:

1. Enter an optional description that helps you identify it later, such as `cold email system`.
2. Leave the expiration and permission options unchanged.
3. Click **Create**.

![Add an optional token description and click Create](screenshots/apify-create-token.png)

## Step 20. Save the Apify token

1. Find the token you want this system to use.
2. Click the **eye** icon to show it.
3. Click the **copy** icon.
4. Paste it after `APIFY_API_TOKEN=` in `.env`.
5. Save the file.

![Show and copy the Apify token you chose](screenshots/apify-token-created.png)

## Step 21. Approve the Apify Actors once

This system uses two [Apify Actors](#part-5-step-3-what-is-an-apify-actor) during a lead search that you approve. **CodeCrafter Leads Finder** finds people and company details. **Million Verifier** checks each email address so your emails do not bounce. Apify requires you to grant each one full permissions once before the system can use it. This permission is separate from approving a paid lead search.

Approve CodeCrafter first. Open [CodeCrafter Leads Finder on Apify](https://console.apify.com/actors/IoSHqwTR9YGhzccez).

1. Click the menu with three dots in the top-right corner. Click **Approve Actor permissions**.

![Open the CodeCrafter menu and click Approve Actor permissions](screenshots/codecrafter-permission-menu.png)

2. Review the full-access warning. Confirm that the Actor is `code_crafter/leads-finder` and was created by **Code Pioneer**. Click **Authorize Actor** only when those details match.

![Review the CodeCrafter permission warning and authorize the Actor](screenshots/codecrafter-permission-dialog.png)

3. Wait for the **Actor permissions approved** confirmation.

![Confirm that CodeCrafter permissions were approved](screenshots/codecrafter-permission-approved.png)

Then approve Million Verifier. Open [Email Verifier by Million Verifier on Apify](https://console.apify.com/actors/VJ5w50TP6mAbyimyO).

1. Click the menu with three dots in the top-right corner. Click **Approve Actor permissions**.

![Open the Million Verifier menu and click Approve Actor permissions](screenshots/million-permission-menu.png)

2. Review the full-access warning. Confirm that the Actor is `account56/email-verifier` and was created by **Million Verifier**. Click **Authorize Actor** only when those details match.

![Review the Million Verifier permission warning and authorize the Actor](screenshots/million-permission-dialog.png)

3. Wait for the **Actor permissions approved** confirmation.

Only you can approve these permissions in Apify. The coding agent cannot approve them for you.

This grants each Actor full access to your Apify data. It does not run either Actor and does not approve spending.

## Step 22. Open Inbox Insiders

> **Skip Steps 22–28 if you use your own inboxes.** If your outreach domains and inboxes are already connected to Instantly, you do not need Inbox Insiders. Leave the `INBOX_INSIDERS_API_KEY` line in `.env` as it is and go to Step 29. If you tell the agent later that you need new inboxes, it asks you to come back to these steps before campaign work starts.

> **Why use Inbox Insiders when you already have Instantly?** Instantly runs the campaign and warms the sending inboxes. Inbox Insiders supplies and configures the dedicated sending domains and inboxes, then connects them to Instantly. This adds one account, one API key, and a separate provider bill. Techify keeps this already-integrated setup because Inbox Insiders currently charges less per mailbox and can connect the same infrastructure to other supported sending platforms. After your email copy is approved and saved, the agent automatically shows the provider-backed pre-tax price and possible tax before asking whether to charge your card.

Open [Inbox Insiders](https://inboxinsiders.io/).

- If you already have an account, click **Login**.
- If you need an account, click **Start your order**.

![Choose Login or Start your order on Inbox Insiders](screenshots/inbox-home.png)

## Step 23. Sign in or create an account

If you already have an account, sign in with your email and password.

If you need an account:

1. Enter your name, email, and a password. The company field is optional.
2. Complete the security check.
3. Click **Create Account**.

![Create an Inbox Insiders account](screenshots/inbox-create-account.png)

## Step 24. Open Settings

After signing in, Inbox Insiders opens the dashboard. Click **Settings** on the left sidebar.

![Open Settings from the Inbox Insiders dashboard](screenshots/inbox-dashboard.png)

## Step 25. Add a payment method

Inbox Insiders requires a payment method before it lets you create an API key. Click **Add Payment Method**.

> **This does not purchase inboxes.** It only adds a payment method to your account. After your email copy is approved and saved, the agent automatically shows the mailbox price and asks one explicit purchase question. Replying **Yes** or **Go ahead** to that purchase question charges this saved card immediately. The same words used earlier to approve copy, save work, continue, or check pricing do not authorize a charge.

![Click Add Payment Method in Inbox Insiders Settings](screenshots/inbox-settings-payment.png)

## Step 26. Complete the payment method setup

1. In the Lead Gen Jay Billing Portal, click **Add payment method**.

![Open the payment method form in the billing portal](screenshots/inbox-billing-empty.png)

2. Enter your payment details.
3. Click **Add**.

![Enter the payment details and click Add](screenshots/inbox-payment-form.png)

4. Confirm that the payment method appears in the billing portal.
5. Click **Back to Lead Gen Jay**.

![Confirm the saved payment method and return to Inbox Insiders](screenshots/inbox-billing-added.png)

## Step 27. Create the Inbox Insiders key

Back in **Settings**, enter a clear name for the key, such as `cold email`. The name is only an example; use any name that helps you recognize the key later.

Click **Create key**.

![Enter a name and create the Inbox Insiders key](screenshots/inbox-key-create.png)

## Step 28. Save the Inbox Insiders key

Inbox Insiders shows the full key once.

1. Click **Copy**.
2. Paste the key after `INBOX_INSIDERS_API_KEY=` in `.env`.
3. Save the file.

![Copy the new Inbox Insiders key and save it securely](screenshots/inbox-key-created.png)

## Step 29. Open Railway

> **Set up Railway or Render, not both.** Both run your hourly lead search in the background. If Railway does not let you create an account, [skip to the Render steps](#part-3-step-36-open-render).

Open [Railway](https://railway.com/). Click **Sign in**.

![Click Sign in on Railway](screenshots/railway-sign-in.png)

## Step 30. Continue with GitHub

Click **Continue with GitHub**. Using GitHub lets Railway connect your private campaign repository later.

![Continue to Railway with GitHub](screenshots/railway-continue-with-github.png)

## Step 31. Authorize Railway in GitHub

Sign in to the same GitHub account that owns your private campaign repository. Complete GitHub's authorization screen if it appears.

![Sign in to GitHub for Railway](screenshots/railway-github-sign-in.png)

## Step 32. Start a Railway project

On the Railway Projects page, click **New** in the top-right corner or click the large **Create a New Project** panel.

![Click New or Create a New Project on the Railway Projects page](screenshots/railway-projects.png)

## Step 33. Create an empty project

Click **Empty Project**. Do not choose a GitHub repository yet. The coding agent checks the planned Railway configuration before anything is deployed.

![Choose Empty Project](screenshots/railway-empty-project.png)

## Step 34. Leave the empty project ready

Keep the new project open. Do not add a service, variables, or a public domain yet.

The project name can be Railway's generated name. The coding agent connects this project later.

![Empty Railway project ready for the coding agent](screenshots/railway-project-ready.png)

## Step 35. Set up Railway billing

A new Railway account starts with a trial that includes a one-time **$5 credit** and lasts for up to **30 days**. You can create and deploy this project during the trial without adding billing. The trial ends when 30 days pass or the $5 credit is used, whichever happens first. Railway then moves the account to its Free plan, where lower limits apply and services can stop when available credit or limits are exhausted.

> **You do not need to add billing yet.** The trial is enough to run your background lead search. In Techify's test, many deployments and test runs barely used the $5 credit. Before the trial ends, come back to this step and subscribe to the Hobby plan, or the background search stops.

Rule: skip the payment for now. Set a reminder on your phone for **25 days from today** that says "Subscribe to the Railway Hobby plan". When it goes off, come back here and do the numbered steps below. Then go to Step 42.

To keep the campaign service running after the trial, unlock Railway's **Hobby** plan. The Hobby plan has a **$5 monthly minimum**. That payment includes the first $5 of Railway usage each month. Railway charges additional usage above $5.

> **This is a paid step.** Railway charges $5 when you subscribe. The subscription then renews monthly until you cancel it.

1. In the Railway workspace menu, expand **Settings**.
2. Click **Billing**.
3. Click **Unlock** beside **Unlock Hobby plan**.

![Open Settings, then Billing, and unlock the Hobby plan](screenshots/railway-billing.png)

4. Enter your card details. Add business information if you need it on the invoice.
5. Click **Subscribe to Hobby Plan** only when you are ready for Railway to charge $5 and start the monthly subscription.

![Review the charge, then subscribe to the Hobby plan](screenshots/railway-hobby-subscribe.png)

## Step 36. Open Render

> **Skip Steps 36–41 if you set up Railway.** Go to Step 42.

Open [Render](https://render.com/). Click **Get started**.

Render runs your hourly lead search in the background, even when your computer is off.

![Click Get started on Render](screenshots/render-home.png)

## Step 37. Sign up with GitHub

Click **GitHub**. Sign in to the same GitHub account that owns your private campaign repository, and approve Render when GitHub asks.

Using GitHub lets Render build the background job from your repository later.

![Sign up to Render with GitHub](screenshots/render-sign-up.png)

## Step 38. Give Render access to your repository

1. In Render, click **New** in the top-right corner.

![Click New in the top-right corner of the Render dashboard](screenshots/render-dashboard-new.png)

2. Click **Cron Job**.

![Click Cron Job in the New menu](screenshots/render-new-menu.png)

3. Under **Git Provider**, click **GitHub**.

![Click GitHub to give Render access to your repositories](screenshots/render-new-cron-github.png)

4. On GitHub, click the account that owns your campaign repository.

![Choose the GitHub account that owns your repository](screenshots/render-github-install-account.png)

5. Click **Only select repositories**, then select your campaign repository.
6. Click **Install** (or **Save** if Render was installed before).

![Select only your campaign repository, then install](screenshots/render-github-install.png)

Back in Render, your repository now shows in the list. Leave this page. Do not create the cron job yourself; the coding agent creates it in Part 4.

If Render still says **No repositories found**, open **Account settings**. Under **Git Deployment Credentials**, click **⋯** on the **GitHub** row, then **Disconnect credential**. Click **Add credential**, choose **GitHub**, and approve it again.

## Step 39. Add a card in Render

Render has no free plan for background jobs. The cron job costs **at least $1 per month** and is billed by the second while it runs.

> **Adding a card does not charge you.** Render charges only after the coding agent creates the cron job in Part 4, and only after you approve it.

1. Click **Billing** in the left sidebar.
2. Under **Payment Method**, add your card.

![Add a card under Payment Method in Render Billing](screenshots/render-billing.png)

## Step 40. Create the Render key

1. Click your profile picture in the top-right corner.
2. Click **Account settings**.

![Click your profile picture, then Account settings](screenshots/render-profile-menu.png)

3. In the right-hand menu, click **API Keys**.
4. Click **Create API key**.

![Click API Keys, then Create API key](screenshots/render-api-keys.png)

5. Enter a name you will recognize later, such as `Cold Email`.
6. Click **Create API Key**.

![Name the Render API key](screenshots/render-api-key-name.png)

## Step 41. Save the Render key

Render shows the key only once.

1. Click the copy button beside the key.
2. Paste the key after `RENDER_API_KEY=` in `.env`.
3. Save the file.
4. Click **Done** in Render.

![Copy the Render key once and save it in .env](screenshots/render-api-key-copy.png)

## Step 42. Open Convex

Open [convex.dev](https://www.convex.dev/). Click **Log in** in the top-right corner.

![Open Convex and click Log in](screenshots/convex-home.png)

## Step 43. Sign in or create a Convex account

Sign in with your preferred method:

- Enter your email address and click **Continue with email**.
- Click **Continue with Google**.
- Click **Continue with GitHub**.

If you do not have a Convex account, click **Sign up** and create one.

![Sign in to Convex or create an account](screenshots/convex-login.png)

## Step 44. Leave Convex ready

When the Convex dashboard opens, leave it as it is. Do not click **Create Project** or **Start Tutorial**. The coding agent creates and deploys the campaign database later.

![Convex dashboard ready for the coding agent](screenshots/convex-ready.png)

## Step 45. Tell the agent everything is ready

Go back to the coding agent. Paste the line that matches what you set up.

If you set up Railway:

> **My keys are saved in .env, I set up Railway, and my Convex account is ready.**

If you set up Render:

> **My keys are saved in .env, I set up Render, and my Convex account is ready.**

The agent first checks the credential entries without showing their values. If one entry needs attention, correct only the entry the agent names and tell it when you are ready to continue.

If you set up Render, the agent also checks that Render accepts your Render key. This check creates nothing in Render.

![Tell the agent the keys and account pages are ready so it can verify them](screenshots/agent-credentials-check.png)

## Step 46. Open the Railway authorization page

> **Skip Steps 46–49 if you set up Render.** Go to Step 50.

After the credentials pass, the agent installs Railway's command-line tool and opens a Railway activation page in your browser.

If Railway shows a short activation code, use the current code from the agent. Do not save or share that code. It expires and a new login creates a different code.

If the browser does not open, click the current Railway link in the agent's message.

![Open the current Railway authorization link supplied by the agent](screenshots/agent-railway-authorization.png)

## Step 47. Review the Railway CLI permissions

Read the permissions on the **Railway CLI** page. Railway explains that the CLI can manage your workspace, projects, deployments, and SSH keys.

Railway selects **All workspaces and projects** by default. Click **Change** and limit access to this campaign project when Railway offers that choice. If you keep the default, the coding agent receives access to every Railway workspace and project shown by your account.

![Review the Railway CLI permissions](screenshots/railway-cli-permissions.png)

## Step 48. Authorize Railway CLI

Click **Authorize** only when the activation page came from the agent in your current setup session. This creates persistent Railway CLI access for the coding agent. You can revoke it later in Railway account settings.

![Click Authorize to connect the current Railway CLI session](screenshots/railway-cli-authorize.png)

If the next page says the connection was refused, return to the agent. The agent starts a fresh login and gives you a new activation page. Do not reuse the old code or old authorization page.

## Step 49. Tell the agent Railway is authorized

Return to the coding agent. Paste this:

> **I clicked Authorize.**

The agent confirms the authorization, finds the empty project you created, and links its **production** environment.

![Confirm the Railway authorization and wait while the agent finds the empty project](screenshots/agent-railway-linking.png)

Wait until the agent confirms that Railway is connected. Nothing is deployed and no service is created in this step.

![Wait for the agent to confirm that the empty Railway project is connected](screenshots/agent-railway-connected.png)

## Step 50. Authorize Convex

The agent starts Convex setup and **opens the Convex authorization page automatically** in your browser.

Sign in with the Convex account you prepared in Step 43. Confirm that the code on the page matches the code shown by the agent, then click **Confirm**.

![Confirm the matching Convex device activation code](screenshots/convex-device-activation.png)

Wait for the page to show **All set!**, then close it.

[Page expired or code different? Open Help.](#part-5-step-9-what-if-something-is-not-working)

![Wait for Convex to confirm that the device is connected](screenshots/convex-device-connected.png)

Return to the coding app. **You do not need to tell the agent that authorization is complete.** The agent detects the approval and continues automatically.

The authorization page expires after about five minutes. If it expires, return to the coding app and wait for the agent to open a new page.

## Step 51. Name the campaign database

When the agent asks for a database name, reply with a short internal name. Most people use their business name in lowercase with hyphens, such as `acme-operations`.

The name identifies where your campaign data lives. Prospects do not see it in your emails.

![Give the agent a short internal name for the Convex campaign database](screenshots/agent-convex-database-name.png)

## Step 52. Finish connecting your tools

Wait while the agent creates, deploys, and checks the campaign database.

Do not continue until the agent confirms that your campaign database was deployed and checked successfully.

[What is Convex? Open Help.](#part-5-step-4-what-is-convex)

After Convex and your background service (Render or Railway) are connected, the agent confirms that the repository and tools are ready.

![Confirm that all five tools are connected and the setup part is complete](screenshots/agent-tools-connected.png)

Upon finishing, here is what you are looking for:

- ☐ The agent says your campaign database was deployed and checked.
- ☐ The agent says Instantly, Apify, Railway or Render, and Convex are connected. Inbox Insiders too, unless you use your own inboxes.
- ☐ You wrote the database name and your background service in your note.

> **Stop if a box is unchecked.** Paste this to the agent: "What is still not connected, and what do I do next?"

The agent then gives you two choices:

- Continue building the campaign in the same conversation.
- Open a fresh agent session to keep the campaign conversation focused.

You do not need a special command. Continue to Part 4.

**Next Steps:** Click the **Build campaign** tab at the top of this guide.

# PART 4 — Build your campaign

## Step 1. Choose where to continue

To stay in the same conversation, reply naturally, for example:

> **Yes, let's build it.**

To use a fresh conversation, open a new agent session in the same project and type:

> **I want to build my campaign.**

The agent supports either choice.

Rule: stay in the same conversation. Open a fresh one only if the agent says this conversation is getting long.

![Choose whether to build the campaign now or continue in a fresh agent session](screenshots/agent-campaign-handoff.png)

## Step 2. Choose an offer document or questions

The agent asks whether you have a Techify-generated offer document or another document about your business and campaign.

If you have a document, tell the agent and drag it into the conversation. Techify exports are supported as HTML, text-based PDF, Markdown, and JSON. The agent also accepts `.docx` and `.txt` files.

If you do not have one, say that naturally. The agent will ask you the questions instead. There is no required command or fixed phrase. These lines work:

> **I have an offer document. I am attaching it now.**

> **I do not have a document. Please ask me the questions.**

Rule: you have a Techify offer document → attach it. It saves you most of the questions.

Do not attach API keys, passwords, payment details, or other secrets.

## Step 3. Answer the campaign questions

Answer one question at a time in your own words. When you supplied a document, the agent saves usable details from it and asks only for information that is missing. If a later document conflicts with an answer you already gave, the agent asks which value is current.

Not sure about an answer? Give your best guess and say "best guess". You can change it in Step 4.

Each accepted answer saves automatically. You can close the coding app and return to the same project later without typing a pause or resume command.

The agent asks only for details that are still missing. If your document already contains a usable answer, the agent saves it and includes it in the final review instead of asking you to confirm it again.

## Step 4. Review what the agent understood

After the questions, the agent creates a Markdown review of your business, offer, audience, sending plan, and campaign preferences.

Click the review file in the agent's message. If it opens as plain Markdown, press `Ctrl+Shift+V` in Visual Studio Code to open the rich preview (Mac: `Cmd+Shift+V`).

![Click the campaign review file in the agent's message](screenshots/agent-brief-review.png)

Upon reading it, here is what you are looking for:

- ☐ Your business name, offer and price are correct.
- ☐ The people you want to email (job titles, company type, locations) are correct.
- ☐ Nothing is made up, such as results or customers you do not have.

Tell the agent what to change, or clearly confirm that the review is correct. The agent handles the internal save action; you do not need to copy an approval sentence. The agent does not paste the full brief into chat.

If every box is checked:

> **The review is correct.**

If something is wrong:

> **Please change this: {WHAT TO CHANGE}.**

Legend: {WHAT TO CHANGE} = the wrong detail and what it should say, in plain words.

## Step 5. Save your campaign details

The agent offers to commit and push the approved campaign details to your private GitHub repository. Review its plain-language file summary and proposed commit message, then approve the save if they are correct:

> **Yes, save it to GitHub.**

The agent excludes `.env`, API keys, local setup state, provider exports, and raw leads. Nothing is committed or pushed until you approve.

[How do I save my work to GitHub? Open Help.](#part-5-step-7-how-do-i-save-my-work-to-github)

## Step 6. Let the agent prepare the campaign

The agent prepares the strategy, targeting rules, qualification rules, sourcing plan, and email copy. It continues through safe local work by itself and stops when it needs a genuine business decision or a separate approval.

You do not need to invent technical instructions for the next stage.

The agent opens the campaign strategy in your editor and summarizes it in chat. Read it and tell the agent if something is wrong.

![Open the campaign strategy from the agent's message](screenshots/agent-strategy-ready.png)

## Step 7. Open the email-copy review

The agent creates one review file and opens or links it for you. The file contains every email that can be used, including each active alternate wording.

![Click the email-copy review file in the agent's message](screenshots/agent-copy-review.png)

Open the file in your coding app. If it opens as plain Markdown, select **Open Preview** or press `Ctrl+Shift+V` in Visual Studio Code (Mac: `Cmd+Shift+V`).

Read every subject and body in the preview.

No email is sent in this step.

## Step 8. Request changes or approve the email copy

Upon reading the emails, here is what you are looking for:

- ☐ Every email sounds like you, and you would send it to a real person.
- ☐ Every claim is true. No results, customers or numbers you cannot back up.
- ☐ Your name, business name and offer are spelled correctly.

Tell the agent what to change, or clearly approve the exact wording you reviewed.

If every box is checked:

> **I approve this email copy.**

If something is wrong:

> **Please change this: {WHAT TO CHANGE}.**

Legend: {WHAT TO CHANGE} = which email, and what it should say instead.

The agent records your approval only after you clearly approve the current wording. If the wording changes later, the agent asks you to review and approve it again.

Copy approval does not approve a purchase, lead search, upload, campaign activation, or sending.

## Step 9. Save the approved copy

Review the agent's file summary and commit message, then approve the commit and push. The agent saves the approved copy for you.

> **Yes, save it to GitHub.**

![Review what the agent will save, then approve the save](screenshots/agent-copy-save.png)

After the save succeeds, the agent first checks whether you already have suitable sending domains and mailboxes. If you do not, it continues automatically to the non-charging mailbox price check. You do not need to ask what comes next or give it a command.

[How do I save my work to GitHub? Open Help.](#part-5-step-7-how-do-i-save-my-work-to-github)

## Step 10. Review the mailbox price

If you already own domains and inboxes from another provider, you can use them. For example, domains bought on Enom, GoDaddy or Namecheap with inboxes on cPanel hosting, Google Workspace or Microsoft 365. They must already be connected to Instantly. The agent finds them in Instantly, confirms which domains are yours, and uses those inboxes. Nothing is purchased. Instantly also checks each domain's MX, SPF, DKIM and DMARC records. If a record is missing, the agent tells you which one and on which domain. Ask whoever hosts your domain's DNS (for cPanel inboxes, usually your hosting company) to add it. Warmup can start while you wait, but the campaign cannot launch until every record passes.

If you already own Inbox Insiders mailboxes, the agent checks Instantly and reuses them instead of showing a new purchase. If they are not connected yet, the agent securely transfers their SMTP/IMAP settings from the matching Inbox Insiders order into Instantly and verifies the connection. It does not show, save, or ask you to copy mailbox passwords. You act only if a provider asks you to sign in or authorize access. This connection does not purchase anything and does not send cold email.

If Instantly does not show your mailboxes yet, the agent first asks where they came from and which domain they use. Answer in your own words.

To connect Inbox Insiders mailboxes automatically, the agent needs the order's **run ID**. This is not the order number shown in the Inbox Insiders web address.

- **The agent bought them for you:** it saved the run ID in the project and finds it itself.
- **You bought them yourself on the Inbox Insiders website:** there may be no run ID. Tell the agent. It explains how to connect them and guides you through any steps you need to do by hand. Never paste a mailbox password into the chat.

![Tell the agent where your existing mailboxes came from and their domain](screenshots/agent-existing-mailboxes.png)

The price step appears only when no suitable existing mailboxes are available.

The agent automatically checks the provider-backed price. Inbox Insiders requires three mailboxes on one domain as its minimum API order. A request for one mailbox is shown as three; the agent must not promise a one-mailbox order. If the first suggested domains are unavailable, the agent automatically searches broader provider-generated alternatives instead of asking you to retry.

You can ask for a theme, word, or style for the sending domain. The agent interprets that intent, searches sensible URL-ready variations, and applies the preference inside the real price check. A multi-word business name does not need to remain two words and does not require you to rename the business. If you choose one of the available domains, the agent checks that exact name again and carries it into the quote and purchase; you do not need to accept the first suggestion.

Requesting this price does not purchase anything. The agent must show the requested and quoted mailbox quantities, domain quantity, monthly charge, one-time charge, pre-tax first invoice, and a warning that the provider may add tax before asking about a purchase.

## Step 11. Review and approve the mailbox purchase

Check the displayed pre-tax price and tax warning. If you want to continue, clearly approve the displayed purchase and possible added tax.

The agent's purchase question states the immediate pre-tax charge, recurring monthly charge, possible added tax, and that your saved Inbox Insiders card will be charged now. Replying **Yes** or **Go ahead** directly to that question authorizes the charge. Or paste:

> **Yes, I approve this purchase and any added tax.**

Rule: the price matches what you expected in **What it costs** (Part 1) → approve. It is much higher → paste "Why is this price higher than about $22.50?" and wait for the answer before you decide.

This is a paid step. Copy approval, GitHub save approval, permission to continue, and the automatic price check do not authorize the purchase. The agent places the order only after the separate purchase question and your direct answer.

## Step 12. Finish provisioning and approve warmup

The agent checks the approved order until Inbox Insiders reports that it is complete. It then confirms that every purchased mailbox is visible, connected, and past setup in Instantly. This check works before the final campaign configuration exists.

If warmup is paused, the agent shows the exact campaign mailboxes and asks whether to enable warmup. Approving this starts Instantly's automated warmup email traffic for those mailboxes. It does not activate the cold-email campaign, upload leads, or make another Inbox Insiders purchase.

> **Yes, turn on warmup.**

Write today's date in your note. Warmup needs at least **two weeks** before launch.

![Review the warmup request, then approve it](screenshots/agent-warmup-approval.png)

After you approve, the agent enables warmup and verifies that every mailbox reports **Warmup active**. It must not tell you to wait for warmup unless Instantly first accepted the activation request. If Instantly rejects the saved key because it lacks `accounts:update`, create a replacement key with the nine scopes from Part 3, Step 11, save it in `.env`, then tell the agent to continue. Instantly does not let you add a scope to an existing key.

![Wait for the agent to confirm that warmup is active on every mailbox](screenshots/agent-warmup-active.png)

The campaign's final runtime configuration cannot be completed until the provider creates the real mailbox addresses. This is expected after an order and is not a failure. The agent continues independent work, such as preparing the lead search, while provisioning runs; you do not need to retry the order or invent another instruction.

Warmup can continue while the agent prepares independent campaign work. Time passing or a provider score alone does not prove that the inboxes are ready to send.

## Step 13. Review the lead-search plan

Before any paid search, the agent shows you a plan: who it will look for, how many searches it holds, how many people each search returns, and the maximum total charge. Reviewing the plan costs nothing.

**How the lead search works**

One search returns a limited number of people, for example 100, and cannot go past them. To reach more people, the plan splits your audience into many smaller searches, such as one job title in one state. Render runs them in the background, one per hour. You can also ask the agent to run the next one right away on your computer.

Every person found goes through three checks. The search confirms they still work at their company, finds their work email if it is missing, and verifies the email so it will not bounce. Only people who pass every check become verified leads, so expect a small share of the people found.

> **Example from Techify's test campaign.** Six searches of 100 people found 526 new people. 84 passed every check and became verified leads, for about $2.50 in Apify charges.

Describe the kind of company you want, not only an industry code. Industry codes cannot tell, for example, a residential contractor from a commercial one, so the agent adds words to include and exclude.

The search can only use preset company sizes and revenue ranges, such as 11-20 employees or $1M to $25M. If your target falls between them, the plan shows your exact target and the wider range it searches. Companies outside your target are removed after the search, but each one still counts toward the search cost.

You choose the audience and the size of each search. Larger searches mean fewer searches but more money per search. The agent tells you roughly how many leads the plan can produce. If that is far below what you want, it suggests more job titles, locations, or industries.

Searches can overlap slightly. Repeated people are removed before any paid checks. If you allowed more than one contact per company, the same searches produce more leads.

Upon reading the plan, here is what you are looking for:

- ☐ The job titles, company type and locations match the people you want to email.
- ☐ The maximum total charge is an amount you are happy to spend.
- ☐ The expected number of leads is close to what you want.

Read the plan. Ask for changes if the audience, limits, or maximum cost are wrong.

The agent also asks once whether you have leads from another tool, such as a CSV export or a tool with an API key. Leads come from the Apify search by default. Your own leads can join them through the same checks; see Part 5, "How do I add leads from another tool?".

## Step 14. Approve the paid lead search

> **This is a paid step.** Approving the search lets it spend up to the maximum total charge you reviewed from your Apify account. It never spends more than that.

Approve only the exact search you reviewed. Changing the audience or raising the budget later needs a new review and approval.

> **I approve this lead search with a maximum charge of {MAXIMUM CHARGE}.**

Legend: {MAXIMUM CHARGE} = the maximum total charge shown in the plan, copied exactly, such as $19. Write it in your note.

The agent must not silently retry a failed or uncertain paid run. Lead-search approval does not approve lead upload, campaign activation, or sending.

## Step 15. Save the approved search before background work

Review the agent's file summary and commit message, then approve the commit and push. Confirm that the agent reports the push succeeded.

> **Yes, save it to GitHub.**

This save is required. Render and Railway build from the pushed repository, so background sourcing cannot safely start from work that exists only on your computer.

[How do I save my work to GitHub? Open Help.](#part-5-step-7-how-do-i-save-my-work-to-github)

## Step 16. Approve the background job

> **Using Railway?** Steps 16–21 say Render. If you set up Railway in Part 3, the same steps happen on Railway.

The agent explains the background job before it creates anything. It is one Render cron job that runs your lead search once an hour. Render bills it by the second while it runs, with a $1 monthly minimum. Creating it starts no search and sends no email.

Approve it in your own words, or paste:

> **Yes, create the background job.**

The agent creates the job from your GitHub repository, adds the keys it needs, and waits until Render reports it is ready. You do not copy keys into Render or open `.env` again.

![The lead-sourcing cron job in the Render dashboard](screenshots/render-cron-job.png)

Do not create a service in Render yourself.

**If you set up Railway:** the coding agent uses the Railway connection completed in Part 3. You do not sign in or authorize Railway again. The agent shows you a read-only configuration plan before it creates a service or changes Railway. Review that plan, then approve it. The agent creates the Railway service and securely adds only the values the background sourcing service needs. You do not copy API keys into Railway. Do not click **GitHub Repository** or deploy the project yourself.

![Review the agent's Railway plan before approving it](screenshots/agent-railway-plan.png)

## Step 17. Check the background job

The agent checks the job's settings for you. Both switches start off, so nothing runs yet. Do not turn them on yourself; the agent asks you in Steps 19 and 20.

You can also see the settings in Render. Open the **lead-sourcing** cron job, then click **Settings**:

1. Under **Deploy**, **Schedule** is `0 * * * *`, which Render shows as **every hour**.
2. The top of the page shows your private GitHub repository and `./Dockerfile`.

![The schedule and repository of the lead-sourcing cron job](screenshots/render-cron-settings.png)

**If you set up Railway:** open the service **Settings** in Railway:

1. **Cron Schedule** is `0 * * * *`, which means once an hour.
2. **Restart Policy** is **Never**, so a failed run is never repeated on its own.
3. **Replicas** is `1`.
4. No public domain is attached.

[What does Render do? Open Help.](#part-5-step-5-what-does-render-do)

## Step 18. Approve the paused Instantly campaign

Verified leads need a campaign to go into. The agent creates your Instantly campaign **paused**, so it cannot send. Your inboxes can still be warming up; that only has to finish before launch.

First it shows the campaign name, sender name, number of inboxes, schedule, daily limits, and the emails in the sequence. Approve the paused Instantly campaign only if these are correct.

> **Yes, create the paused campaign.**

Creating it does not upload leads, activate it, or send email.

## Step 19. Approve the lead upload

Decide whether Render may add verified leads to the paused campaign as it finds them. The agent shows the campaign and the maximum number of leads Render may add.

- Approve the lead upload now, and verified leads appear in the paused campaign automatically.
- Or wait, review the verified leads first, and approve the upload later.

Rule: not sure → approve now. The campaign stays paused, so nothing is sent.

> **Yes, upload verified leads to the paused campaign.**

After you approve, the agent adds your Instantly key to Render and turns uploads on. Each new lead search needs its own upload approval.

Lead upload does not activate the campaign or send email.

## Step 20. Turn on the background search

The agent asks before it turns on the hourly schedule. This is when spending starts.

> **Yes, turn on the hourly search.**

Every hour, Render runs the next search, checks the people it found, and saves the verified leads. If uploads are on, it also adds them to your paused campaign. You do not need to keep your computer on.

Render stops by itself when the approved budget is used up or every search has run. To stop it earlier, ask the agent to switch the schedule off.

To get leads sooner, ask the agent to run the next search now. It runs on your computer and uses the same approved budget.

## Step 21. Check your leads anytime

Ask the agent at any time, for example:

> **How many verified leads do I have?**

The agent tells you how many searches have run, how many verified leads were found and uploaded, and how much has been spent.

You can also look for yourself:

- **Instantly:** open the paused campaign to see the uploaded leads.
- **Apify:** click **Runs** to see each run and its cost. [How do I read Apify runs? Open Help.](#part-5-step-3-what-is-an-apify-actor)

Some leads are unsure: one fact about them is missing or a little outside your target, for example no company size. These leads are not thrown away. The agent shows them in groups, such as "52 have no company size in the data", and asks you to include or leave out each group. Your answer also applies to later leads with the same reason, so each kind of unsure lead is asked about only once.

When the search stops, the agent tells you why. To find more leads, ask for a new search plan and start again at Step 13. To add leads from another tool, see [How do I add leads from another tool?](#part-5-step-13-how-do-i-add-leads-from-another-tool)

## Step 22. Run the launch-readiness review

After the campaign's minimum warmup period, ask the agent to check launch readiness. The agent refreshes current provider status only after explaining the read-only checks and receiving approval.

Rule: fewer than two weeks since the warmup date in your note → wait. Two weeks or more → paste:

> **Please run the launch-readiness check.**

When the agent explains the read-only checks, reply **Yes**.

Continue only when the agent reports **LAUNCH READINESS: PASS**. A warmup date or score by itself is not a pass.

Rule: the result is not PASS → paste "What do I need to fix before launch?", do what the agent says, then run the check again.

## Step 23. Approve launch separately

Review the paused campaign in Instantly one final time. Confirm the sender accounts, schedule, daily limits, lead count, sequence, tracking settings, and stop-on-reply behavior.

Upon reviewing it, here is what you are looking for:

- ☐ The agent reported **LAUNCH READINESS: PASS**.
- ☐ The sender accounts are your warmed-up inboxes.
- ☐ The emails are the ones you approved in Step 8.
- ☐ The daily limits and schedule match what the agent showed you.

Starting the campaign and sending email require a final, separate decision. Nothing earlier in this guide authorizes launch. The agent never starts the campaign. When the readiness result passes and you deliberately decide to start sending, you start the campaign yourself in the Instantly dashboard.

After launch, check your Instantly inbox for replies every day. To find more leads later, go back to Step 13.

**You are done.**

# PART 5 — Help

## Step 1. What is the `.env` file?

The `.env` file is a private list of your keys. It lives only on your computer, inside this project. The project reads it to connect to your accounts.

Never send it to anyone or paste it into the chat. It is never saved to GitHub.

Render keeps its own, separate list of keys, called **Environment Variables**. The agent copies only the keys Render needs into it for you.

- `.env` holds keys used on your computer.
- Render **Environment Variables** holds keys used by Render. On Railway, this list is called **Variables**.

They are two different places. Changing a key in one place does not change it in the other. When you change a key, tell the agent so it can update Render too.

## Step 2. What is an API key?

An API key is a long secret code, like a password made for apps. It lets this project use one of your accounts, such as Instantly or Apify, without your normal login.

Anyone who has the key can use that account, so keep it secret. Put a key only in `.env`. If a key is ever shared by mistake, delete it in that provider's settings and create a new one.

## Step 3. What is an Apify Actor?

Apify is a website that runs small programs in the cloud. Each program is called an [Actor](https://docs.apify.com/academy/getting-started/actors). You give it instructions, it does one job, and it hands back the results.

This campaign uses these Actors:

- **CodeCrafter Leads Finder** finds people who match your audience, plus details about their companies.
- **Harvest LinkedIn Profile Scraper** checks that each person still works at their company and helps find missing work emails.
- **Million Verifier** checks each email address so your emails do not bounce.

They run only after you approve a lead search, and every run has a spending limit. Only CodeCrafter and Million Verifier need your one-time approval in [Part 3, Step 21](#part-3-step-21-approve-the-apify-actors-once).

To see what ran and what it cost, click **Runs** in Apify's left sidebar. Each part of a lead search appears as its own run, with the number of results and the cost.

![Check each Actor run, its results, and its cost under Runs in Apify](screenshots/apify-runs.png)

## Step 4. What is Convex?

Convex is your campaign's online notebook. It remembers every lead, every search, and every dollar spent, so nothing is lost or paid for twice, even when your computer is off.

The agent sets it up for you. You only sign in and allow the connection.

## Step 5. What does Render do?

Render is a computer in the cloud that works for you in the background. Every hour, it runs the next part of your approved lead search, even when your own computer is off. It saves the leads in Convex.

Render has two on/off settings. The agent manages both for you:

- `PIPELINE_SCHEDULE_ENABLED` turns the hourly lead search on or off.
- `PIPELINE_UPLOAD_ENABLED` lets Render add verified leads to your paused Instantly campaign.

Both start as `false`, which means off. The agent turns each one on only after you approve that step. The search stops by itself when your approved budget is used up.

Render can never start your campaign or send email. To stop the background work early, ask the agent to switch the schedule off.

You do not have to wait for the next hour. Ask the agent to run the next part of the search now, and it runs it on your computer.

If you set up Railway in Part 3, Railway does this job instead. It works the same way, with the same two settings.

## Step 6. How do I come back to my work later?

You can stop at any point. Your progress is saved in the project.

1. Open your IDE and open the same project folder.
2. Open your coding agent. Continue the old conversation or start a new one.
3. Ask something like:

> **Where did we leave off?**

The agent reads your saved progress, gives a short recap, and tells you the next step.

## Step 7. How do I save my work to GitHub?

The agent normally saves for you. First it shows a list of the files and a short commit message. Approve only when both look right.

If the agent cannot save, do it yourself:

1. Click the **Source Control** icon on the left sidebar.
2. Review the listed files under **Changes**.
3. Type the commit message the agent gave you into the message box.
4. Click the arrow beside **Commit**, then click **Commit & Sync**.

![Type the commit message, then choose Commit and Sync](screenshots/vscode-commit-sync.png)

## Step 8. What if a screen looks different?

Apps change their screens often. Take a screenshot of the whole page and send it to the agent. It will tell you where to click now.

## Step 9. What if something is not working?

Every computer and account is a little different, so a step can fail. Tell the agent what happened, or send it a screenshot.

The agent fixes the problem itself, including in the project's own files. This project is yours, so the agent may change any part of it. If a fix changes how your campaign works, such as who is targeted, what is spent, or what is sent, the agent explains it and asks you first. If it needs something only you can do, such as a login or a payment, it tells you in plain words.

**If something goes wrong, say this (copy-paste fixes):**

| Problem | Paste this to the agent |
| --- | --- |
| The agent stops, stalls, or gives half an answer | *Continue: finish your previous answer now, using the work you already did.* Send the same line again until it finishes. |
| The agent asks you to paste a key into the chat | *Do not ask for keys in chat. My keys are saved in .env. Please check them there.* |
| You see a red error or code you do not understand | *I see this error. Please fix it and tell me in plain words what happened.* Then paste the error or a screenshot. |
| You do not understand what the agent asked | *Please explain that again in simple words, and tell me exactly what to click or type.* |
| You lost your place | *Where did we leave off? What is my next step in the setup guide?* |
| A screen looks different from this guide | *My screen looks different from the guide. Here is a screenshot. Where do I click now?* |
| Something wants to spend money you did not approve | *Stop. Do not spend anything. Show me what was about to be charged and why.* |
| A sign-in or authorization page expired | *The page expired. Please start a fresh login and give me the new link.* |

Still stuck after two tries? Send a screenshot of the agent's last message in your Techify Slack channel.

## Step 10. How do I replace a key?

1. Open `.env`.
2. Replace only the key the agent names.
3. Save `.env`.
4. Tell the agent the key is ready to check again.

## Step 11. What do I do after my tools are connected?

After your background service and Convex are connected, continue in the same conversation or open a fresh session.

In the same conversation, say something like:

> **Yes, let's build it.**

In a fresh session, type:

> **I want to build my campaign.**

## Step 12. How do I get the latest template?

When Techify tells you the template has been updated, ask your agent:

> **Update my template.**

The agent shows you what changed and asks before applying it. Your campaign, your settings and your keys are not touched. If you changed one of the template's files yourself, your change is kept and combined with the update.

Afterwards the agent tests the project and asks you to approve saving it. If the update changes your campaign database, the agent asks you to approve updating it; your leads stay as they are. If your background search is running, it also tells you whether Render or Railway needs to redeploy.

## Step 13. How do I add leads from another tool?

You can add leads that you already have, for example a CSV export from another lead tool. If the tool has an API, the agent can connect to it instead.

Put the file in your project folder. Then tell the agent where the leads come from, for example:

> **Add the leads in leadsgorilla-export.csv to my campaign.**

The agent reads the file and matches its columns, such as name, company and email. Then it runs the free checks. These checks remove people who are already in your campaign, people without a usable work email, and people who do not fit your target.

Next, the agent tells you how many leads are left and what their checks cost. The cost never goes over what is left of your lead-search budget. The agent checks each person's job and email, as it does for searched leads. This applies even if the tool calls its list verified, because only a fresh check shows that an address is safe to send to. Nothing is paid for until you say yes.

Sometimes the job cannot be confirmed: the lead has no LinkedIn link, or LinkedIn shows the company only by the same name. The agent keeps the lead, marks the job as not confirmed, and still checks that the email belongs to the company in your file.
