# Campaign strategy: US Service Business AI Outreach Cold Email

Status: draft for client confirmation. Source of truth: the approved campaign brief (`intake.json`). Nothing here adds a fact the client did not supply.

## Campaign objective

Book strategy calls with owners and operations leaders of small and medium US service businesses who want to grow, by showing that ThirdPower AI pinpoints the pain points costing them the most and builds and runs custom solutions designed to cut costs and grow revenue.

## Internal-only identity and claim controls

- External brand: **ThirdPower AI** only. Website: https://thirdpowerai.us (not used in Email 1).
- Sender: **Emory Brown, Founder**, writing in the first person singular ("I").
- Prohibited external identity: **KORTYX**. Never appears in subject, body, signature or fallback.
- Proof posture: limited proof. No client results exist yet, so the emails lead with the problem, the custom approach, the founder's background and the delivery model.

## Offer and call to action

- Offer: custom AI automation solutions for service businesses, combined with hands-on business consulting. Emory learns each client's goals and strategy, identifies their key pain point, then designs, configures and runs the right mix of AI voice agents, AI agents, workflow automation, reporting and growth services to remove it.
- Outcome: the key pain point is gone, the team gets time back, and the business grows in line with its goals.
- Delivery: custom-built, set up and run for the client, live within 30 days.
- Call to action: book a strategy call. Asked as a simple reply ("open to a short call?") so there is no link in Email 1.

## Ideal customer profile

- **Industries:** law offices, private medical practices, cosmetic dentists, medical spas, fertility clinics, real estate, estate planners, funeral services.
- **Location:** United States (companies, not just people, located in the US).
- **Size:** 2 or more employees (strict minimum), no upper employee limit.
- **Revenue:** about $500K a year or more, as a rough guide. Missing or estimated revenue does not by itself exclude a company.
- **Buyer roles:** owners and decision-makers (Owner, Co-Owner, Founder, Co-Founder, CEO, President, Managing Partner, Partner, Practice Owner, Medical Director, Physician Owner, Broker/Owner, Managing Broker, Funeral Director/Owner) and operations leaders (Practice Manager, Office Manager, Operations Manager, Director of Operations, COO). More than one person per company may be contacted.
- **Trigger and signals:** businesses that take bookings by phone or email; signals of growth ("want to scale") are an email angle, not a search filter.
- **Must-have rules, with uncertainty preserved:**
  - Takes appointments by phone or email. If unclear, **hold for client review**.
  - Does not use an AI receptionist. If unclear, **hold for client review**.
- **Exclusions:** large companies and enterprise-size organizations, including national chains and hospital systems. Earlier contacts, unsubscribed and blocked contacts, and personal or free email addresses are always excluded. The exact size threshold that marks a company as "large" is proposed in the lead-search plan for the client to approve.

## Pain, desired outcome, and current alternatives

- **Pain:** calls that go to voicemail or get answered late, slow replies to email inquiries, and staff hours lost to scheduling, follow-ups and intake. In booking-driven businesses, a slow response can send a client to a competitor.
- **Desired outcome:** every inquiry answered and booked quickly, less admin, and a team focused on clients and growth.
- **Current alternatives:** front-desk staff, answering services, voicemail, or off-the-shelf software the team has to set up and maintain itself.

## Differentiation and proof

- **Custom, not one-size-fits-all:** the solution is built around the client's own goals and strategy.
- **Consulting plus implementation:** Emory diagnoses the business problem first, then builds.
- **Done for them:** ThirdPower AI sets it up and runs it; clients go live within 30 days.
- **Approved claims (only these may be used):**
  1. Founder Emory Brown has 20+ years of experience supporting Exelon/Pepco, Verizon and SiriusXM, with a degree in Economics from Duke and a master's in Engineering & Technology Management from Penn.
  2. Clients go live within 30 days; ThirdPower AI configures and operates the solution for the client.
  3. SOC 2-ready controls, HIPAA-aware workflows, and no model training on client data.
- **Pending claims:** none.
- **Prohibited claims:** any client results or performance numbers, including the website's 98% response rate, 3x qualified bookings, 60% less admin time, $250K average revenue recovered, and the industry-specific results (law offices $250K+, cosmetic dentists 3x consults, medical spas 70% booking lift).
- **Proof matched to objection:** "Will this work for a business like mine?" is answered with the custom, goals-first approach, never with invented results. "Is it safe with client data?" is answered with claim 3. "Do we have time for this?" is answered with claim 2.

## Objections and honest responses

- *"We already have a receptionist."* The goal is not to replace people but to cover what slips through: after-hours calls, peak times, and repetitive admin.
- *"We tried software before and nobody used it."* ThirdPower AI sets it up and runs it; the team does not have to learn a new tool.
- *"Is our data safe?"* SOC 2-ready controls, HIPAA-aware workflows, and client data is not used to train models.
- *"Do you have results?"* Honest answer: the strategy call is where Emory maps the specific problem and what fixing it would look like. No result figures are quoted.

## Messaging angles

1. **Pain/trigger:** everyday admin quietly drives up costs, and slow responses let new clients and revenue go elsewhere (Email 1).
2. **Custom approach plus credibility:** built around their goals, by a founder with 20+ years supporting large companies (Email 2).
3. **Opportunity cost / effort:** no new tool to learn and nothing to manage; live within 30 days, with data safeguards (Email 3).
4. **Break-up:** a polite close that leaves the door open (Email 4).

## Apify sourcing specification

- **Source type:** filter-based people and company search (reviewed lead-finder Actor), US only.
- **Filters:** the eight industries above (mapped to the Actor's industry and keyword filters), the buyer titles above, US person and company location, company size of 2+ employees.
- **Slicing:** many narrow searches (for example, one title group in one state or industry) so no single search hits its result cap. The exact slices, people per search and maximum total charge are shown to the client for approval before any paid call.
- **Required fields:** full name, job title, company name, company domain or website, company location, LinkedIn profile URL when available, and a stable source identifier for deduplication.
- **Candidate exclusions before paid checks:** duplicates, non-US companies, companies under 2 employees, likely large or enterprise organizations, free or personal email domains, and previously contacted or suppressed people.
- **Boundaries:** candidate caps and a USD charge ceiling per approved search envelope. Railway or Render runs approved searches; the coding assistant does not start paid searches casually.

## Work-email enrichment and verification specification

- **May be missing after search:** work email, revenue, LinkedIn URL.
- **Required before verification:** a work email on the company's own domain, confirmed current employment, and a company that passes qualification.
- **Verification:** every selected work email is verified with Million Verifier. Only `safe` results reach the campaign; risky, unknown and invalid addresses are dropped. Addresses are re-checked right before upload when the last result is older than 30 days.

## Personalization policy

- **Mode:** category-level only. Every recipient gets the same approved group sentence; no prospect-specific claims and no implied individual research.
- **Approved group sentence (fallback and default):** "In most service businesses, everyday admin like scheduling, follow-ups and intake quietly drives up costs, while slow responses let new clients and revenue go elsewhere."
- **Why it is true of everyone:** every contacted company must take appointments by phone or email (a must-have rule); companies where that is unclear are held for review, not contacted.
- **Greeting:** "Hi <first name>," when a trusted first name exists, otherwise "Hello,".

## Copy constraints and unsupported claims to avoid

- Plain text, no links or scheduling URLs in Email 1, no attachments, no images, no tracking.
- No em dashes, no fake "Re:" or "Fwd:" subjects, no guarantees, no invented familiarity or compliments.
- No client results, metrics, testimonials, client names, pricing or guarantees.
- No "KORTYX". Signature: Emory Brown, ThirdPower AI.
- One call to action per email: a short strategy call.
- Any reply stops the sequence so Emory can respond personally.
