---
document: privacy
title: Privacy Policy
version: '0.1.0-draft'
status: draft
updated: '2026-12-25'
summary: What data StreamerPay holds about visitors, notify-me sign-ups, streamers, buyers and players, why we hold it, who receives it, how long we keep it, and how to see or delete it.
---

## 1. Who we are and what this policy covers

**1.1** {{company.legal_name}} runs StreamerPay and sells the games on it. We decide why and how the data in this policy is used, so we are the controller of that data. Our registration number is {{company.registration_number}}. Our postal address is {{company.postal_address}}, {{company.country}}.

**1.2** This policy covers you if you are one of these people:

- (a) a visitor: anyone who opens StreamerPay (section 4);
- (b) a person who asks to be told when a Game launches (section 5);
- (c) a streamer who gave us an email address through our form (section 6);
- (d) a Creator (section 7);
- (e) a Buyer (section 8);
- (f) a player of one of our Games (section 9);
- (g) anyone who replies to our emails or writes to us (clauses 6.7 and 8.6).

**1.3** You can be more than one of these at once. A Creator who buys a Game is also a Buyer, and both sections apply. One email address has one StreamerPay account.

**1.4** These documents go with this policy: the Cookie and Device Notice, the Creator Terms, the Buyer Terms, the Refund Policy and the Game Licence. The Cookie and Device Notice says what we store on your browser or computer.

**1.5** Twitch, YouTube, Google and Stripe have their own pages and their own privacy policies. When you sign in on Twitch's page or pay on Stripe's page, their policy covers what they do there. This policy covers what we receive from them.

**1.6** You do not have to give us any data. Some things do not work without it. We cannot make an account without an email address, give you a Code without a verified channel, sell you a Game without an email address, or pay you without bank details.

## 2. The short version

**2.1** This section is a summary. The rest of the policy gives the detail.

- (a) We do not sell your data. We show no ads and use no advertising or analytics trackers of our own.
- (b) Creators do not learn from us who bought a Game with their Code. We do not show them your email, name, country or the price you paid (clause 11.2).
- (c) We do not store your IP address in our database or our logs. We store a scrambled code made from it, and we change the key regularly (section 10). Our host and some other companies in section 18 see your address and may keep it for a time under their own rules.
- (d) We never see or store your full card number. Stripe handles the payment.
- (e) We watch Creators' channels to find streams and videos of our own Games. For everything else we keep whether the channel is live and since when, a few facts about the channel, such as its age, its followers and the date of its last stream (clause 7.1), and for 90 days the notice that told us.
- (f) We use AI to sort email replies, to draft messages and to answer Buyers' first questions. AI never decides about money or refunds.
- (g) You can ask for a copy of your data, or for its deletion, at any time. Sales records stay for as long as tax law makes us keep them.

## 3. Words we use

**3.1** These words have the same meaning throughout:

- (a) "We", "us" and "our" mean {{company.legal_name}}, the company that runs StreamerPay and sells the games.
- (b) "StreamerPay" means the website, store, apps and services that we run.
- (c) "Game" means a computer game that we sell as a download, with its updates and any playtest or early build of it.
- (d) "Creator" means a streamer or video maker who has joined StreamerPay and has a Code.
- (e) "Buyer" means a person who has a buyer account or buys a Game from us.
- (f) "Code" means a Creator's own code, such as MAYA, which gives a Buyer 10% off and tells us which Creator to pay.
- (g) "Order" means one purchase of one Game by one Buyer.
- (h) "Refund Window" means the time in which a Buyer can ask for a change-of-mind refund. It starts when payment for an Order is confirmed and lasts 14 days, unless a different number of days was set for the Game when the Order started checkout.
- (i) "Cleared" means that the Refund Window of a sale has ended and the sale is not refunded, disputed or on hold.
- (j) "Personal data" means anything about a person we could identify, directly or by combining records.

**3.2** Each table in this policy gives a reason in law for using the data. We use four:

- (a) "Contract": we need the data to do what you asked us to do, or to keep our agreement with you.
- (b) "Legal duty": a law makes us keep or use the data, for example tax law.
- (c) "Consent": you said yes. You can take it back at any time, and that does not undo what happened before.
- (d) "Our interest": we have a fair reason that does not outweigh your rights. The table names the reason. You can object (clause 22.5).

**3.3** "Simplified address" means your email address in lower case, without the part after a plus sign. For Gmail addresses the dots are removed as well. We use it to spot the same person signing up twice.

## 4. Visitors

**4.1** This table covers everyone who opens StreamerPay, signed in or not.

| Data                                                                                                                                                         | Where it comes from                   | Why we use it                                                                                        | Reason in law                                  | Who receives it                                    | How long we keep it                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Your IP address, while our servers answer you                                                                                                                | Your internet connection              | To send you the page                                                                                 | Our interest: running the site                 | DigitalOcean, our host                             | We do not store it. See section 10                                                  |
| A try counter: a keyed hash of your IP address, account, email address or device code, and how many tries you made                                           | Your request                          | To stop floods of requests and code guessing                                                         | Our interest: security                         | DigitalOcean                                       | About 1 day                                                                         |
| A visit through a Creator's link or page: the Code, the Game, any tag in the link, the time, a keyed hash of your IP address, and your browser's family name | The link you opened, and your browser | To count visits for each Code and tag, to check that a Creator's link works, and to spot fake visits | Our interest: fair credit and fraud prevention | DigitalOcean. The Creator sees counts only         | 90 days. After that we keep totals with no IP hash                                  |
| The Code in the link you opened                                                                                                                              | The link                              | To show the discount and apply it at checkout                                                        | Contract                                       | DigitalOcean                                       | See the Cookie and Device Notice, clause 3.1                                        |
| Your theme, motion and time zone settings                                                                                                                    | You, or your browser                  | To show pages the way you chose, and dates in your time zone                                         | Our interest: a usable site                    | DigitalOcean                                       | In your browser for up to 1 year. See the Cookie and Device Notice                  |
| Technical logs: the time, the page address without secret tokens, the kind of request, the result and a request number                                       | Our servers                           | To find and fix faults                                                                               | Our interest: a working site                   | DigitalOcean, and the company that stores our logs | 30 days                                                                             |
| Error reports: what failed, where in our code, and the request number                                                                                        | Our servers                           | To find and fix faults                                                                               | Our interest: a working site                   | Sentry                                             | 90 days                                                                             |
| Bot check signals on some forms, such as your IP address and technical details of your browser                                                               | Your browser                          | To tell people from bots                                                                             | Our interest: security                         | Cloudflare                                         | Cloudflare decides. We keep only whether the check passed, while we handle the form |

**4.2** Our logs leave out IP addresses, cookies, passwords and secret links. Error reports leave out cookies, page headers, form contents, your IP address, and everything after the question mark in a page address.

**4.3** We use no analytics service, no advertising network and no social media tracker of our own. Twitch's player can set its own cookies if you start it (clause 4.5). We count visits ourselves, and only visits that come through a Creator's link or page. With each one we note whether it looks like the Creator's own.

**4.4** A tag is a short label a Creator adds to a link, for example one per video. It tells the Creator which video or placement brought visits. It says nothing about who you are.

**4.5** On a Creator's page you can press "Play stream" while the Creator is live on Twitch. Twitch's player then loads, and Twitch receives your IP address and can use its own cookies. The Cookie and Device Notice explains this in clause 5.3.

## 5. Notify-me sign-ups

**5.1** You can ask us to email you when a Game launches. This table shows what we keep.

| Data                                                                                                                                    | Where it comes from                        | Why we use it                                                                    | Reason in law                         | Who receives it                                  | How long we keep it                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Your email address and its simplified form                                                                                              | You                                        | To ask you to confirm, and to send you one launch email for that Game            | Consent                               | Resend, our email service. Creators never see it | Not confirmed: 30 days. Confirmed: until 90 days after the launch email, or until you ask us to delete it |
| The Game, and the Code that was applied when you signed up                                                                              | The link you opened, or the Code you typed | To credit the Creator's sign-up count, and to put that Code in your launch email | Our interest: fair credit             | DigitalOcean. The Creator sees only a number     | The same                                                                                                  |
| When you signed up, confirmed or unsubscribed, and the version of the sentence you agreed to                                            | Your actions                               | To prove you said yes, and to count each address once per Game                   | Our interest: proof and fair counting | DigitalOcean                                     | The same                                                                                                  |
| Whether your sign-up counts for the Creator, and if not, why: a throwaway address, or many sign-ups from one IP address in a short time | We work it out                             | To give Creators credit for real people only                                     | Our interest: fraud prevention        | DigitalOcean. The Creator sees only a number     | The same                                                                                                  |
| The emails we sent you: your address, the kind of email, the time, the delivery number, and whether one bounced or was marked as spam   | Our records                                | To send each email only once, and to stop when your address does not work        | Our interest: no repeated emails      | Resend                                           | Until 90 days after the launch email                                                                      |
| A hash of the secret in your confirmation link                                                                                          | We make it                                 | To check that the link is real                                                   | Our interest: security                | DigitalOcean                                     | The same. The link itself works for 24 hours                                                              |
| A keyed hash of your IP address                                                                                                         | Your internet connection                   | To spot bursts of fake sign-ups                                                  | Our interest: fraud prevention        | DigitalOcean                                     | 90 days                                                                                                   |

**5.2** You are on the list only after you confirm. The form says, with the name of the Game: "We'll email you once, when the Game launches. Unsubscribe any time." We email you a link once, and you confirm by using it. If you do nothing, that is the only email you get.

**5.3** Your yes covers one launch email for that Game. It carries the Code that was applied when you signed up. You can buy with that Code, another Code or no Code. The Code on your Order decides who earns the commission.

**5.4** We do not count throwaway email addresses or repeat sign-ups for a Creator. We check the ending of your address against a list of throwaway email services. If the same address signs up twice for one Game, the first confirmed sign-up keeps the credit.

**5.5** You can change your mind at any time. Use the unsubscribe link in the email, or write to us (section 27).

**5.6** Before a Game launches, a Creator's stream can show an alert that someone signed up. It names the Game and the Creator's Code. It never says who you are.

## 6. Streamers who filled in our form

**6.1** Before StreamerPay opened, we ran a form for streamers. It said: "We will reach out to you with a prospect of revenue from your streams." If you got an email from us that invites you to join, this is how we got your address. You typed it into that form.

**6.2** We write first only to streamers who used that form. Everyone else hears from us because they joined, bought a Game or asked to be told about a launch. We do not buy lists of addresses. We do not email people whose address someone else gave us.

**6.3** This table shows what we keep.

| Data                                                                                                                                                           | Where it comes from                                                | Why we use it                                                                                                   | Reason in law                         | Who receives it                                                   | How long we keep it                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Your email address and its simplified form                                                                                                                     | Our form                                                           | To send you at most 3 emails inviting you to join                                                               | Consent                               | Resend                                                            | Until 12 months after our last email to you. If you join: while your account is open |
| Your name, if the form had it, and the date you filled it in                                                                                                   | Our form                                                           | To tell you why we are writing                                                                                  | Our interest: clear emails            | Resend, inside the email                                          | The same                                                                             |
| A link to your channel, if you gave us one                                                                                                                     | Our form, or your reply                                            | To save you typing it when you join. We still check that the channel is yours                                   | Our interest: easier sign-up          | DigitalOcean. Anthropic can see it if it is in your reply         | The same                                                                             |
| Whether your email provider accepts mail                                                                                                                       | Public internet records about the part of your address after the @ | To avoid sending mail that bounces                                                                              | Our interest: clean sending           | The internet's address system sees only that part of your address | The same                                                                             |
| Which emails we sent you, when, which wording, and whether one bounced or was marked as spam                                                                   | Our records                                                        | To keep to the limit of 3, to learn which wording works, and to stop when too many bounce or are marked as spam | Our interest: fewer and better emails | Resend                                                            | The same                                                                             |
| What you did in the 3 days after one of our emails: answered it, signed in or unsubscribed                                                                     | You                                                                | To learn which wording works, and to stop using one that makes people leave                                     | Our interest: fewer and better emails | DigitalOcean                                                      | The same                                                                             |
| Whether you pressed a sign-in button on the page our email opened                                                                                              | Your action                                                        | To learn which wording works                                                                                    | Our interest: better emails           | DigitalOcean                                                      | The same                                                                             |
| Your replies: your address, the text, the time, how the reply was sorted, and a one-line summary that the AI wrote                                             | You                                                                | To answer you, and to stop writing if you ask                                                                   | Our interest: answering you           | Resend. Anthropic gets the text (section 13)                      | 12 months after we get the reply                                                     |
| Notices that an email bounced or was marked as spam                                                                                                            | Resend                                                             | To stop emailing you                                                                                            | Our interest: not bothering you       | DigitalOcean                                                      | 90 days after we handle the notice                                                   |
| The do-not-email list and your email choices: your simplified address, the reason, where it came from, the date, and which kinds of email you turned off or on | You, Resend or us                                                  | To never email you by mistake                                                                                   | Our interest: respecting your choice  | DigitalOcean                                                      | For as long as we send email. See clause 20.5                                        |

**6.4** The first email goes on the first day of your group. The second goes 4 days after the first. We hold the third until we have news, which is the first playtest or the first launch. There is never a fourth.

**6.5** The emails stop as soon as you sign in, join, reply, unsubscribe, or tell us you are not a streamer. An automatic out-of-office reply does not count as a reply. They also stop if your email provider tells us that the address does not exist, or if you mark one as spam.

**6.6** If you join StreamerPay, we link this record to your new account. This happens when you sign in from our email, or when your account has the same address.

**6.7** We keep the text of your reply encrypted in our database. Your address, how the reply was sorted and the one-line summary are stored next to it without that extra encryption. A person can read them in our own console. We also bring in replies that people sent to the form's automatic email, if we still have them. We read those only to find the channel link you gave us, and to stop writing to you if you asked us to. Resend can also keep its own copy of an email for a time that it sets.

**6.8** Our form's file can have a notes column. We read it only to look for a channel link. We do not keep the notes.

## 7. Creators

**7.1** Your account and channel:

| Data                                                                                                                                                      | Where it comes from                                                             | Why we use it                                                                      | Reason in law                              | Who receives it                                                   | How long we keep it                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| From Twitch: your account ID, login name, display name, the web address of your profile picture, your email address, and which permissions you gave us    | Twitch, when you sign in. Your names and picture also once an hour (clause 7.3) | To make your account and your Code, and to prove the channel is yours              | Contract                                   | DigitalOcean. Resend gets your email address when we write to you | While your account is open. After that see section 23                             |
| From Google: your Google account ID and email address                                                                                                     | Google, when you sign in                                                        | To make your account                                                               | Contract                                   | The same                                                          | The same                                                                          |
| Your YouTube channel: its ID, its name and the web address of its picture. We read the link you paste and the public description, but we do not keep them | You, and YouTube                                                                | To prove the channel is yours. We look for a short code you add to the description | Contract                                   | DigitalOcean                                                      | Refreshed or deleted within 30 days (clause 15.6)                                 |
| A channel check you started: the channel's ID, name and picture address, and the short code we gave you                                                   | You, and YouTube                                                                | To check that the channel is yours                                                 | Contract                                   | DigitalOcean                                                      | Until you finish it, or 7 days                                                    |
| Your page name and Code                                                                                                                                   | Made from your channel name                                                     | To give you a page, links and credit                                               | Contract                                   | Public                                                            | Your Code is never deleted (clause 20.4)                                          |
| Which version of our terms you agreed to, and when                                                                                                        | You                                                                             | To prove what we agreed                                                            | Our interest: proof                        | DigitalOcean                                                      | As long as your sales records (clause 20.2)                                       |
| Your signed-in sessions: a hash of a random token, how you signed in, and the start, last use and end                                                     | Your browser                                                                    | To keep you signed in, and to sign you out                                         | Contract                                   | DigitalOcean                                                      | 30 days after the session ends                                                    |
| Your settings: email choices, pause date, time zone, tool settings, and the amounts you last saw on your dashboard                                        | You, or your browser                                                            | To follow your choices, and to show what changed since your last visit             | Contract                                   | DigitalOcean                                                      | While your account is open. Your email choices stay longer (clause 20.5)          |
| Facts about your channel: its age, when it last had a stream or video, followers or subscribers, and average viewers of streams of our Games              | Twitch and YouTube                                                              | To set your tier (section 12), and to decide whether to offer you a call           | Our interest: fraud prevention and support | DigitalOcean                                                      | While your account is open. YouTube facts are refreshed or deleted within 30 days |
| Notes a founder writes about your account                                                                                                                 | Us                                                                              | To help you and to handle problems                                                 | Our interest: running the program          | DigitalOcean                                                      | While your account is open                                                        |
| What we took off your page after a report: which part, when, and why                                                                                      | Us                                                                              | To keep it off, and to tell you why                                                | Our interest: acting on reports            | DigitalOcean                                                      | While your account is open                                                        |
| A case about your account: what we asked you to fix, why and since when it is suspended, the facts behind that, what our review found, and how it ended   | Us, you, your sales and your channel                                            | To decide about your account, and to tell you why                                  | Our interest: acting on broken rules       | DigitalOcean                                                      | 24 months after it ended (clause 20.8)                                            |

**7.2** When you sign in with Google, Google also sends us your name and profile picture. We do not store them.

**7.3** We never store the sign-in tokens that Twitch or Google give us. We read your account once while you sign in, and then drop the token. For Twitch we also cancel it. After that we ask Twitch once an hour for your channel's names and picture, which anyone can see there, so that your page still leads to your channel when you rename it. This ends when the monitoring does (clause 14.12).

**7.4** Your streams, videos and links:

| Data                                                                                                                               | Where it comes from    | Why we use it                                                                | Reason in law                            | Who receives it                                | How long we keep it                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| Whether your channel is live, and since when                                                                                       | Twitch and YouTube     | So we never message you while you are live, and to run your tools            | Our interest: not disturbing your stream | DigitalOcean. Your page can show it            | While your account is open                                                       |
| Whether you were live, or had just been, when somebody bought with your Code typed in                                              | Our records            | To notice a Code that is used far from your streams (clause 12.1)            | Our interest: preventing fraud           | DigitalOcean                                   | 63 days                                                                          |
| Streams and videos of our Games: the ID, title, Game, times, length, why we counted it and whether your link works                 | Twitch and YouTube     | To show you your results, and to tell you when a link is missing             | Contract                                 | DigitalOcean. Your page can show recent videos | Streams: while your account is open. Videos: refreshed or deleted within 30 days |
| Notices from Twitch and YouTube about your channel: that you went live or offline, a new title or category, a new or changed video | Twitch and YouTube     | To handle each notice once, and to find out what went wrong if we missed one | Our interest: running your tools         | DigitalOcean                                   | 90 days after we handle the notice                                               |
| Your play sessions with a Creator copy of a Game                                                                                   | The Game               | To see that you streamed the Game, when the session and your stream overlap  | Contract                                 | DigitalOcean                                   | Clause 9.1                                                                       |
| Counts of visits, chat commands and notify-me sign-ups for your Code                                                               | Visitors and chat bots | To show you what works                                                       | Contract                                 | You                                            | While your account is open, and then clause 20.6                                 |
| Your milestones: joined, link live, active, first sale, first payout and similar                                                   | Our records            | To show your progress, and to measure how the program does                   | Our interest: improving the program      | DigitalOcean                                   | Clause 20.6                                                                      |

**7.5** Your money:

| Data                                                                                                                                     | Where it comes from                                 | Why we use it                                                                   | Reason in law                  | Who receives it                                                      | How long we keep it                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Each sale with your Code: the Order number, Game, date, your commission, its state and any hold                                          | Orders                                              | To work out and pay what you earn                                               | Contract, and legal duty       | Our accountant, in totals or as records                              | Clause 20.2                                                                           |
| Payout details: your legal name, country and bank details                                                                                | You, in your dashboard, once you have money waiting | To pay you, and to check who we pay (the next three rows)                       | Contract                       | Our bank                                                             | While your account is open, and then clause 20.2                                      |
| Keyed hashes of your bank details, of your account number and of its end                                                                 | We make them                                        | To spot one bank account used by two Creators, and details that we have already | Our interest: fraud prevention | DigitalOcean                                                         | The same                                                                              |
| The date and result of the sanctions check on your name and country                                                                      | A sanctions list, or our bank                       | To follow sanctions law and our bank's rules                                    | Legal duty                     | Our bank                                                             | The same                                                                              |
| Payouts: the amount, month, date, bank reference, and the reason if one failed                                                           | Us and our bank                                     | To pay you and to prove it                                                      | Contract, and legal duty       | Our bank and our accountant                                          | Clause 20.2                                                                           |
| Who invited you, when, and any correction                                                                                                | The invite link you used                            | To pay a share to the Creator who invited you. It never reduces your earnings   | Contract                       | The Creator who invited you sees only what clauses 11.6 and 11.7 say | Clause 20.2                                                                           |
| Fraud checks: refund and dispute rates for your Code, and matches between accounts on bank account, payout name, card, device or IP hash | Orders and accounts                                 | To stop self-purchases, fake sales and fake invites                             | Our interest: fraud prevention | DigitalOcean                                                         | While your account is open, and then clause 20.2 for any check that changed a payment |
| Dashboard sightings: a keyed hash of your IP address and a hash of your device ID                                                        | Your browser, when you open your dashboard          | To tell your own purchases and link visits apart from other people's            | Our interest: fraud prevention | DigitalOcean                                                         | 90 days                                                                               |

**7.6** If tax law requires information from you before we can pay you, we will ask for it in your dashboard and tell you which law asks for it. We will add it to this policy first.

**7.7** We ask for bank details only in your dashboard. We never ask for them by email or chat.

**7.8** What we send you and what you send us:

| Data                                                                                                           | Where it comes from | Why we use it                                                                                  | Reason in law                              | Who receives it                                         | How long we keep it                         |
| -------------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------- | ------------------------------------------- |
| Emails we sent you: the kind, wording, time and delivery number, and whether one bounced or was marked as spam | Our records         | To keep to our own limits, to avoid sending twice, and to stop when your address does not work | Our interest: fewer emails                 | Resend                                                  | While your account is open                  |
| What you did in the 3 days after one of our emails: answered it, signed in, unsubscribed or paused our emails  | You                 | To learn which wording works, and to stop using one that makes people leave                    | Our interest: fewer and better emails      | DigitalOcean                                            | While your account is open                  |
| Notices about our terms or your account: their text, when we sent them and when you saw them                   | Our records         | To tell you, and to show later what we told you and when                                       | Our interest: proof                        | Resend                                                  | As long as your sales records (clause 20.2) |
| Your replies and messages to us                                                                                | You                 | To answer you                                                                                  | Contract, or our interest in answering you | Resend. Anthropic gets the text of replies (section 13) | 12 months after we get them                 |
| What you enter when you book a call with a founder                                                             | You                 | To hold the call                                                                               | Contract                                   | The booking service                                     | As the booking service says                 |

**7.9** These things about you are public, because they are how the program works: your page, your channel name and picture, your Code, your link, whether you are live, and your recent videos of our Games. You can choose whether to appear in the "Live now" space on a Game's page.

**7.10** A streamer you invite sees your channel name when they sign up, because we tell them who invited them.

**7.11** We make your Creator account when you come back from Twitch or Google, before you agree to the Creator Terms. If you stop there, we delete your email address, your channel details and your Twitch or Google account ID after 90 days. A sign-in with Twitch also makes your Code at that moment, and a Code is never deleted (clause 20.4).

## 8. Buyers

**8.1** Your account and Orders:

| Data                                                                                                                                                                                 | Where it comes from      | Why we use it                                                             | Reason in law                    | Who receives it                             | How long we keep it                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ | ------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| Your email address, its simplified form and the date your account was made                                                                                                           | You                      | To sign you in, send receipts and give you your library                   | Contract                         | Resend and Stripe                           | While your account is open                                                  |
| Your 6-digit sign-in code, stored as a hash                                                                                                                                          | We make it               | To check that the address is yours                                        | Contract                         | Resend sends it to you                      | It works once, for 10 minutes. We delete it within 1 day                    |
| Your signed-in sessions, as in clause 7.1                                                                                                                                            | Your browser             | To keep you signed in                                                     | Contract                         | DigitalOcean                                | 30 days after the session ends                                              |
| Your Order: the number, Game, price, discount, tax, total, dates, status and terms version, and the country, and where tax needs it the state or postcode, that the tax was based on | You, us and Stripe       | To sell you the Game and to keep our books                                | Contract, and legal duty         | Stripe and our accountant                   | Clause 20.2                                                                 |
| The Code on your Order, whether it came from a link or you typed it, and any tag in the link                                                                                         | You, or the link         | To give you the discount and to credit the Creator                        | Contract                         | The Creator sees only what clause 11.1 says | Clause 20.2                                                                 |
| Your agreement that the download starts at once, and the time (EU and UK)                                                                                                            | You                      | To prove your choice                                                      | Legal duty                       | Resend, inside your receipt                 | Clause 20.2                                                                 |
| A keyed hash of your IP address, at checkout                                                                                                                                         | Your internet connection | To spot Creators buying with their own Code, and stolen cards             | Our interest: fraud prevention   | DigitalOcean                                | 90 days after the Order                                                     |
| A hash of your device ID, at checkout                                                                                                                                                | Your browser             | The same, and to tell whether a Creator's Buyers are different people     | Our interest: fraud prevention   | DigitalOcean                                | 13 months after the Order                                                   |
| The country your IP address points to, at checkout                                                                                                                                   | Your internet connection | To answer a payment dispute                                               | Our interest: defending payments | Stripe, in a dispute                        | 13 months after the Order                                                   |
| The emails we sent you about your Orders: your address, the kind of email, the time, the delivery number, and whether one bounced or was marked as spam                              | Our records              | To send each email only once, and to stop when your address does not work | Our interest: no repeated emails | Resend                                      | While your account is open, or until an open Order is settled (clause 23.1) |

**8.2** Your payment:

| Data                                                                                                                                                   | Where it comes from  | Why we use it                                                                                                                                    | Reason in law                                              | Who receives it                      | How long we keep it                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------ | ----------------------------------- |
| Stripe's numbers for your payment, the card fee and Stripe's risk level                                                                                | Stripe               | To confirm the payment, work out the split and hold risky sales                                                                                  | Contract, and our interest in preventing fraud             | Our accountant gets amounts          | Clause 20.2                         |
| Card fingerprint: a code Stripe gives to each card. It is not your card number                                                                         | Stripe               | To spot the same card used by a Creator and a Buyer, or by several Buyer accounts                                                                | Our interest: fraud prevention                             | DigitalOcean                         | 13 months after the Order           |
| Payment messages from Stripe. They can hold the name, email, country and address you gave Stripe, and your card's brand, expiry date and last 4 digits | Stripe               | To record what happened to the payment, and to spot a Creator who bought with their own Code, by comparing your name with Creators' payout names | Contract, legal duty, and our interest in preventing fraud | DigitalOcean                         | 90 days after we handle the message |
| Refunds: your request, the reason, the result and the dates                                                                                            | You, us and Stripe   | To handle your refund                                                                                                                            | Contract, and legal duty                                   | Stripe                               | Clause 20.2                         |
| Payment disputes: the status, amount, result and the proof we sent                                                                                     | Stripe and your bank | To answer the dispute                                                                                                                            | Our interest: defending payments                           | Stripe, and through Stripe your bank | Clause 20.2                         |

**8.3** You type your card number on Stripe's payment page. We never receive the full number or the security code.

**8.4** If your bank disputes a payment, we can send Stripe your receipt, your download log, when you activated the Game, your playtime, and the country your IP address pointed to when you bought it.

**8.5** Your library:

| Data                                                              | Where it comes from | Why we use it                                    | Reason in law                            | Who receives it      | How long we keep it          |
| ----------------------------------------------------------------- | ------------------- | ------------------------------------------------ | ---------------------------------------- | -------------------- | ---------------------------- |
| Which Games you have, how you got them and whether each is active | Us                  | To let you download and play                     | Contract                                 | DigitalOcean         | While your account is open   |
| Your downloads: the Game, version and time                        | Our servers         | To limit misuse, watch costs and answer disputes | Our interest: costs and fraud prevention | Stripe, in a dispute | 13 months after the download |
| Devices and playtime                                              | The Game            | See section 9                                    | See section 9                            | See section 9        | See section 9                |

**8.6** Support:

| Data                                                                                                                                         | Where it comes from                  | Why we use it                                     | Reason in law                        | Who receives it                                                                  | How long we keep it                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Your messages to support, the Order they are about, and our answers                                                                          | You and us                           | To help you                                       | Contract                             | Anthropic, when the AI assistant answers (section 13). Resend, when we email you | 24 months after the last message                                             |
| Crash logs and system details, if you attach them                                                                                            | You                                  | To see why the Game does not work                 | Contract                             | DigitalOcean                                                                     | 90 days                                                                      |
| A case about your licence: which clause of the Game Licence we think you broke, when we told you, when we paused your copy, and how it ended | Us, you, your Order and your devices | To decide about your licence, and to tell you why | Our interest: acting on broken rules | Resend, when we email you                                                        | 24 months after the last message, or until the case is over if that is later |

**8.7** When you buy with a Code, the Creator's stream can show an alert within about a minute. It says that someone just got the Game with that Code. It never shows your name, email, country or price. If you tell the chat that you just bought the Game, people may guess that the alert is yours.

**8.8** If we give you a review copy and you have no account yet, we make one with your email address, so that the copy is there when you sign in. If we take the copy back before you use it, and you use the account for nothing else, we delete your email address 30 days later.

## 9. Players

**9.1** Our Games talk to StreamerPay. This table shows what they send. It applies to every copy: one you bought, a Creator copy, a playtest copy and a review copy.

| Data                                                                                                    | Where it comes from                                       | Why we use it                                                                                                     | Reason in law                              | Who receives it      | How long we keep it                                                                                                                       |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Activation: the 8-letter code on your screen, your computer's name, the Game, the platform and the time | The Game, and you when you approve it                     | To link the Game to your account. We show you the computer's name so you can see what you approve                 | Contract                                   | DigitalOcean         | 30 days after the code expires                                                                                                            |
| Install ID: a random number made when the Game is installed                                             | The Game                                                  | To count your devices. You can use 3 at once                                                                      | Contract                                   | DigitalOcean         | While you have the Game, and 30 days after you no longer have it                                                                          |
| Your devices: the install ID, name, platform, and when we first and last saw it                         | The Game                                                  | To show your devices and let you remove one                                                                       | Contract                                   | DigitalOcean         | While you have the Game, and 30 days after you no longer have it                                                                          |
| Licence records: a number, the install ID, and the start and end dates                                  | Us                                                        | To let you play, offline too, and to stop a refunded copy                                                         | Contract                                   | DigitalOcean         | While you have the Game, and 30 days after you no longer have it                                                                          |
| Play sessions: a random number, the version, platform, start, end and which minutes you played          | The Game sends a signal every 60 seconds                  | To apply the 2-hour refund limit, to answer disputes and, in a Creator copy, to match your play with your streams | Contract, and our interest in fair refunds | Stripe, in a dispute | 13 months after the session. After that we keep only your total playtime, while you have the Game and 30 days after you no longer have it |
| In a Creator copy only: chapters and checkpoints you reached, and when                                  | The Game                                                  | To follow the progress of a series on stream                                                                      | Our interest: supporting Creators          | DigitalOcean         | While you have the Game, and 30 days after you no longer have it                                                                          |
| Crash reports: the version, platform, install ID, a code for the kind of crash, and the Game's log file | The Game, at the next start after a crash, if you say yes | To fix the Game, and to check refund requests                                                                     | Consent                                    | DigitalOcean         | 90 days                                                                                                                                   |
| Which version of the Game Licence you accepted, and when                                                | You, at checkout or at first start                        | To prove what we agreed                                                                                           | Our interest: proof                        | DigitalOcean         | As long as your Order records (clause 20.2)                                                                                               |
| The Game's version                                                                                      | The Game                                                  | To tell you when there is an update                                                                               | Contract                                   | DigitalOcean         | We do not keep the check itself                                                                                                           |

**9.2** The Games do not read your computer's hardware serial numbers.

**9.3** You can play offline. The Game keeps your play sessions on your computer for up to 30 days, and sends them when you are online again. A Creator copy does the same with chapters. A crash log waits there for up to 30 days until you say if we may have it. If our servers are down, you can still play.

**9.4** If someone else plays your copy, their minutes count together with yours. We do not know who is playing.

**9.5** Section 16 says more about playtime and crash logs.

## 10. IP addresses, device IDs and hashes

**10.1** Your IP address is the number that your internet connection uses. Our servers need it to answer you. We do not write it into our database or our logs.

**10.2** In some places we store a keyed hash of it. A keyed hash is a scrambled code made from your address and a secret key. Of a newer address (IPv6) we take only the first 64 bits, which stand for the whole home or office network. The same address gives the same code while we use the same key. The address cannot be read out of the code. A person who has the key could test a guessed address against it, so we treat the code as personal data and keep the key outside the database.

**10.3** We store this keyed hash with visits (clause 4.1), notify-me sign-ups (clause 5.1), dashboard sightings (clause 7.5) and Orders (clause 8.1). Try counters use a separate one (clause 10.6).

**10.4** We change the key every month. We destroy an old key once the next key has been in use for 35 days. After that nobody can match the old codes to an address, and that includes us. This happens at most about 66 days after we stored the code.

**10.5** We compare these codes only with codes from the last 30 days.

**10.6** To limit tries, we count requests under a separate keyed hash. It is made from the same part of the address as in clause 10.2, so a home or office network counts as one. We delete these counters after about 1 day.

**10.7** Your device ID is a random number that we make and keep in a cookie in your browser. It is not built from your fonts, screen or hardware. We do not use such fingerprinting. The Cookie and Device Notice says when we set it.

**10.8** We store a keyed hash of a Creator's bank account number, next to the encrypted details, to spot the same account twice. That key changes rarely, because we need to compare old and new accounts.

**10.9** If you joined from our form (section 6) and delete your account, we keep a keyed hash of your simplified address for 12 months. The form's file still has your row, and this is how a later copy of that file does not bring you in again.

## 11. What Creators and others can see

**11.1** A Creator sees this about sales with their Code: the Game, the date, their own commission, its state, and a short reason if the sale was reversed, such as a refund. They also see how many sales came from each stream or video. They also see, by Game and month, how many Orders with their Code we treated as their own purchase.

**11.2** We do not show a Creator a Buyer's email address, name, country, card, device or IP hash, or the price a Buyer paid. A Creator does see what they earned on each sale. Tax and card fees differ from place to place, so that amount can hint at the price and at the kind of country the Buyer is in. It does not say who the Buyer is.

**11.3** A Creator sees how many people signed up to be notified. They never see the email addresses.

**11.4** A Creator's stream overlay and in-game badge can show that a sale happened, and can count sales. They never show a name, price, country or earnings. Alerts are sent only after our fraud checks pass.

**11.5** Chat commands such as !game and !code are fetched by a chat bot. We count how often each command is used per minute. We do not record who typed it. Every answer is public text.

**11.6** A Creator who invited another streamer sees one combined total of their referral share, by state. They also see how many of the streamers they invited have joined and how many are active. We do not show them another Creator's sales, games, dates or earnings. Clause 11.7 explains the one case in which the total can give them away.

**11.7** If only one of the streamers that a Creator invited has sales with their Code, the total comes only from that streamer. We then update it once a month, when we prepare the payouts, and not sale by sale. The inviter can still work out from it roughly what that streamer earned that month.

**11.8** A streamer who joins through an invite sees the channel name of the Creator who invited them.

**11.9** Our founders can see the records in this policy when they need them to run StreamerPay. They sign in with passkeys, and every action in our console is logged. Bank details are decrypted only by the job that makes the bank file.

## 12. Decisions made by software

**12.1** Software makes the first decision in the cases below. The right-hand column says when a person is involved without you asking.

| Decision                               | What it looks at                                                                                                                                                                                                                    | What happens                                                                                                                                                                                                                                                                                                                     | When a person looks                                                                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Right to withdraw (EU and UK)          | Whether you live there, whether you ticked the box and your receipt confirms it, whether the download has started, and the end of the legal period                                                                                  | The refund is approved at once, however long you have played                                                                                                                                                                                                                                                                     | Not needed                                                                                                                                                                        |
| Refund within the rules                | The Refund Window of 14 days, and either that the Game was never activated, or that playtime is under 2 hours and every device was in contact with us in the last 24 hours                                                          | The refund is approved at once                                                                                                                                                                                                                                                                                                   | Not needed                                                                                                                                                                        |
| Refund with playtime missing           | Whether we have playtime from each device                                                                                                                                                                                           | We ask you to open the Game online once and ask again                                                                                                                                                                                                                                                                            | A founder looks if there is still no playtime after 48 hours                                                                                                                      |
| Refund outside the rules               | More than 14 days, or 2 hours of play or more, and no right to withdraw                                                                                                                                                             | It is declined. You can still say that the Game does not work, or that you have a legal right to a refund                                                                                                                                                                                                                        | A founder reviews those two cases                                                                                                                                                 |
| Refund under review                    | Whether a founder decided within 3 days, whether you had a refund before or a founder said no to a request for the Order before, and any fraud flag                                                                                 | If nobody decided in 3 days it is approved, unless you had a refund before, a founder said no before, or the Order has a fraud flag                                                                                                                                                                                              | A founder decides the rest                                                                                                                                                        |
| Risky payment                          | Stripe's risk level                                                                                                                                                                                                                 | Stripe blocks the highest risk. For raised risk the Buyer gets the Game at once, and the Creator's commission waits until the sale would clear                                                                                                                                                                                   | Not needed. The hold ends by itself if there is no dispute or warning                                                                                                             |
| Warning that a card was stolen         | A notice from Stripe                                                                                                                                                                                                                | We refund the Order at once and end the licence for that Game                                                                                                                                                                                                                                                                    | On request                                                                                                                                                                        |
| Payment dispute                        | Whether the Order has activation or playtime records, and whether we have paid you back or still owe it to you                                                                                                                      | The licence for that Game is paused while the dispute is open. If the Order has activation or playtime records, or if you have your money back already, we send the proof to Stripe. If not, or if the money is yours anyway, we accept the dispute                                                                              | On request                                                                                                                                                                        |
| Own purchase                           | The same account, card, device or IP hash as the Creator, or later the same payout name                                                                                                                                             | The Creator gets no commission and no alert, and it does not count as a sale. The Buyer keeps the Game                                                                                                                                                                                                                           | Repeats go to a founder                                                                                                                                                           |
| Different Buyers                       | Whether the account, card, email address and device of each Buyer differ from those of the Creator's other Buyers                                                                                                                   | It decides which sales get the launch boost, and when a Creator's first payout can go out. Nothing changes for the Buyer                                                                                                                                                                                                         | On request                                                                                                                                                                        |
| Tier                                   | Whether the channel is at least 30 days old and had a stream or video in the last 60 days, and any fraud signal                                                                                                                     | If not, the tier is "limited": no playtest builds and no "Live now" space. The Code and commission are the same                                                                                                                                                                                                                  | On request. It moves up by itself after the Creator has published a stream or video of one of our Games with their Code or a working link, and 1 sale to someone else has Cleared |
| Many refunds                           | More than 15% refunds over the last 20 or more Orders with a Code                                                                                                                                                                   | On-stream sale alerts stop for that Code                                                                                                                                                                                                                                                                                         | On request                                                                                                                                                                        |
| Many disputes                          | More than 1% disputes over 90 days, and at least 3 disputes                                                                                                                                                                         | The Creator's payout is held                                                                                                                                                                                                                                                                                                     | A founder reviews it                                                                                                                                                              |
| Same person on both sides of an invite | Bank account, card, payout name, device, or IP hash within 30 days                                                                                                                                                                  | The referral share stays on hold                                                                                                                                                                                                                                                                                                 | A founder decides. Software alone does not release or cancel it after a match                                                                                                     |
| Code used far from any stream          | When typed Codes are used, compared with the Creator's usual pattern                                                                                                                                                                | It is flagged. Nothing changes by itself                                                                                                                                                                                                                                                                                         | A founder investigates                                                                                                                                                            |
| Payout country                         | A list of countries under sanctions                                                                                                                                                                                                 | Payout details cannot be saved                                                                                                                                                                                                                                                                                                   | On request                                                                                                                                                                        |
| New bank details                       | Whether they are a change; whether your email address or sign-in changed, or you came back to a closed account, before them; whether another Creator gave the same account; and whether our email about your first ones reached you | After a change, or if your address, sign-in or account changed before, the next payout is on hold for 7 days. A founder then looks at them, and also if another Creator gave the same account, which holds nothing by itself. If our email did not reach you, your payouts wait until a founder knows that the details are yours | On request                                                                                                                                                                        |
| Notify-me count                        | A list of throwaway email services, repeats, and bursts from one network                                                                                                                                                            | The sign-up is not counted for the Creator                                                                                                                                                                                                                                                                                       | On request                                                                                                                                                                        |
| Too many tries, or a failed bot check  | Try counters, and Cloudflare's check                                                                                                                                                                                                | You are asked to wait and try again                                                                                                                                                                                                                                                                                              | On request                                                                                                                                                                        |

**12.2** You can ask for a person to look at any of these decisions. Write to {{company.contact_email}} and tell us what happened. A person will read your side, decide again without relying only on the software, and tell you the result and the reason within 14 days. For a decision about a Creator account we may need up to 30 more days, and we then tell you why (clause 28.3 of the Creator Terms).

**12.3** We do not use health data, religion, politics or other sensitive facts in these decisions.

**12.4** Software alone never suspends or closes an account. A person decides that.

**12.5** The Creator Terms, the Buyer Terms and the Refund Policy give the full rules for commission, holds, misuse and refunds.

## 13. How we use AI

**13.1** We use Claude, an AI model from Anthropic. Our own code decides when it runs and what happens with the answer. This table lists every use and the text that Anthropic gets.

| Use                                                                   | What we send                                                                                                                          | What we get back                                                                                                                | What happens next                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Sorting replies to our emails                                         | The text of your reply without the quoted older messages, the subject line, and which step of our emails you are at                   | A category, any channel links, the topics of your questions, whether a person is needed, how sure it is, and a one-line summary | Our code follows a fixed rule for each category                                  |
| Finding a channel link in older replies to our form's automatic email | The text of the reply, only if a simple search finds no link                                                                          | The link                                                                                                                        | It is saved with your record. We still check the channel when you join           |
| Drafting an answer to a question                                      | Your reply, and answers that the founders wrote and approved                                                                          | A draft                                                                                                                         | A founder reads it, changes it if needed and sends it. None is sent by itself    |
| Drafting or rewording our own messages                                | A message with blanks where names and numbers go                                                                                      | A draft with the same blanks                                                                                                    | Our code fills the blanks from our records. A founder approves the wording first |
| Answering Buyers' support questions                                   | What you type to the assistant. If the answer needs it: your Order status, which Games you have, and whether an Order can be refunded | An answer based on our help pages                                                                                               | You see the answer. If it cannot help, your messages go to a person              |

**13.2** We do not add your email address, name, bank details, payment details, IP hash or device ID to what we send. If you write such things in your reply or question, Anthropic gets them as part of your text. Please leave out what we do not need.

**13.3** AI does not decide about refunds, commission, payouts, tiers or closing an account. The assistant can look things up and point you to the right page. It cannot change anything.

**13.4** If you write "unsubscribe", "stop" or "remove me", our code stops the emails before any AI sees the reply. This works even if the AI is down.

**13.5** If the AI is not sure, gives no usable answer, or says a person is needed, a founder handles your message. Angry, legal, press and money messages always go to a founder.

**13.6** A founder can correct how a reply was sorted. We use corrected replies to test that sorting still works after we change our instructions. We take out names, addresses and links before we keep a reply for longer than the 12 months in clause 6.3.

**13.7** We label the assistant as AI, and you can ask for a person at any time through our support form.

**13.8** Anthropic handles this text for us, to give us the answer. It may keep the text for a time, for example to check for misuse. Our contract with it sets the limits.

## 14. Stream and video monitoring

**14.1** We follow only channels of Creators who joined and proved that the channel is theirs. Clause 14.4 describes the one check that also sees other channels.

**14.2** On Twitch, we get a notice when a Creator goes live, goes offline, or changes the category or title. When a stream starts we ask Twitch for its category and title.

**14.3** We save a stream only if its category is one of our Games, if its title has the Creator's Code or the name of one of our Games, or if the Creator played a Creator copy for at least 10 minutes during it. For any other stream we keep that the channel is live and since when. The notice that Twitch sent us can also hold the title and the category. We delete each notice 90 days after we handle it.

**14.4** Every 10 minutes we ask Twitch which channels are live in our Games' categories. This catches notices that we missed. We count channels that do not belong to a Creator, and store nothing about them.

**14.5** On YouTube, we get a notice when a Creator uploads or edits a video. We look the video up once. We also check the list of uploads once a day. If a video is live, we check it every 5 minutes until it ends.

**14.6** We save a video only in these cases. We discard everything else.

- (a) Its title, description or tags name one of our Games.
- (b) The Creator registered the video with us.
- (c) The Creator played their Creator copy of a Game in the 14 days before.

**14.7** After a YouTube notice, we treat a Creator as possibly live for 3 hours, so that we do not send a message at a bad time.

**14.8** We check whether the links in a saved video's description lead to StreamerPay with the Creator's Code. We follow at most 5 redirects and stop at the first link to us. YouTube Shorts are checked for the Code as text instead.

**14.9** We compare the times you played a Creator copy with the times you streamed. An overlap of at least 10 minutes shows that you streamed the Game.

**14.10** We do not record your stream, read your chat, or collect data about individual viewers from Twitch or YouTube. We do see numbers, such as followers and average viewers.

**14.11** We use this data to show your results, send your recap after a stream, tell you about a missing link, send you other tips (clause 17.1), unlock your invite link, avoid messages while you are live, and turn on the mode that hides money on your dashboard. We also use it to set your tier, to decide whether you count as active, to show you in the "Live now" space if you chose that, and to check whether your Code is typed in at times when you have no stream or new video (clause 12.1).

**14.12** To stop it, disconnect StreamerPay in your Twitch settings or close your account. We then cancel the notices and delete the monitoring data. YouTube has no such switch, because there we use only public data. Write to us instead. Without monitoring we cannot see your streams or videos, but your Code and links keep working while your account is open.

## 15. Twitch, Google and YouTube

**15.1** StreamerPay uses YouTube API Services. That is how we find your channel, your uploads, your live videos and the links in your descriptions.

**15.2** Google's Privacy Policy covers what Google does with your data. You can read it at https://policies.google.com/privacy. YouTube's Terms of Service are at https://www.youtube.com/t/terms.

**15.3** When you sign in with Google, we ask only for your basic account details and your email address. We cannot upload, change or delete anything on your channel.

**15.4** Later we may ask for one more permission, which lets us read which YouTube channel is yours. We will ask you at that moment, and you can say no and use the description code instead. We would use it only to find your channel.

**15.5** You can remove StreamerPay's access to your Google account at https://myaccount.google.com/permissions. You can remove it from Twitch at https://www.twitch.tv/settings/connections.

**15.6** We refresh or delete the data we got from YouTube within 30 days. This covers your channel's details and your saved videos.

**15.7** When you sign in with Twitch, we ask only to read your email address, along with your public account details. Twitch's privacy notice is at https://www.twitch.tv/p/legal/privacy-notice/.

**15.8** We use data from Twitch, Google and YouTube only for the features in this policy. We do not sell it, use it for ads, or use it to train AI models.

**15.9** Twitch, Google and YouTube know that you use StreamerPay when you sign in through them. When we ask them about your channel, they can see that we asked.

## 16. Playtime and crash logs

**16.1** We count playtime because our change-of-mind refund depends on it: within 14 days, and under 2 hours of play. The Refund Policy has the full rule. We also use playtime to answer a payment dispute and, in a Creator copy, to match your play with your streams.

**16.2** While you play, the Game sends a signal every 60 seconds. We mark that minute as played. If two devices play in the same minute, it counts once.

**16.3** We accept offline playtime only for the time your offline licence was valid, and never more than the time that really passed. If a device sends us more, for example because its clock is wrong, we keep how many minutes that were. They are not playtime, but a person may have to look at them when you ask for a refund.

**16.4** A crash log is the text file that the Game writes while it runs. If the Game stopped without closing properly, it asks you the next time you start it if it may send the last log. We do not collect memory dumps.

**16.5** A crash log can contain more than errors. It can list your graphics card, system version and folder names. A folder name can include the user name of your computer account.

**16.6** We use crash logs to fix the Game and to check a request that says the Game does not work. We delete them after 90 days.

**16.7** You can ask for your playtime record at any time (section 22).

## 17. Emails and how to stop them

**17.1** This table lists every kind of email we send, and the switch that stops it.

| Email                                                  | Who gets it                              | Limit                                                                     | Switch               |
| ------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------- | -------------------- |
| Invitations to join                                    | Streamers who filled in our form         | 3 in total                                                                | News and invitations |
| Launch email                                           | People who confirmed a notify-me sign-up | 1 per Game                                                                | News and invitations |
| Playtest invitation                                    | Creators who can get playtest builds     | When a playtest opens, and when its end moves                             | News and invitations |
| Tips: link fixes, ideas and reminders to invite others | Creators                                 | 1 every 14 days, and not while you are live unless it has waited 24 hours | Tips                 |
| Recap after a stream                                   | Creators                                 | 1 a day                                                                   | Recaps               |
| Receipts and refund messages                           | Buyers                                   | One per event                                                             | None                 |
| Sign-in codes and confirmations you asked for          | Buyers, Creators and notify-me sign-ups  | When you ask                                                              | None                 |
| Payout and first-sale messages                         | Creators                                 | One per event                                                             | None                 |
| Security notices, such as changed bank details         | Creators                                 | One per event                                                             | None                 |
| Notices about our terms, this policy or your account   | People with an account                   | When there is something to tell                                           | None                 |

**17.2** You can stop emails in these ways:

- (a) Press the unsubscribe link at the bottom of an email, then press the button on the page that opens.
- (b) Use the unsubscribe button that your email app shows.
- (c) Reply with "unsubscribe", "stop" or "remove me".
- (d) Turn single kinds on or off on the email settings page behind the unsubscribe link, or in your dashboard.
- (e) Creators can pause tips, recaps and playtest invitations for 30 days with one click.

**17.3** The unsubscribe link and the button in your email app take effect within 1 minute. If you reply instead, it takes effect when we have handled your reply, at the latest 3 days after it reaches us. An email that is already on its way can still arrive.

**17.4** After you unsubscribe you still get the emails in the table that have no switch: receipts, payout messages, security notices, notices about our terms, and emails you ask for, such as a sign-in code. If you sign up for a launch email after you unsubscribed, you get that one too. You can turn one kind of email back on later without the others.

**17.5** If your email provider tells us that your address does not exist, or if you mark an email from us as spam, we stop all email to that address. This includes receipts and sign-in codes. Write to us from any address if you want them back. Once we know that the address is yours, we send them again within 3 days.

**17.6** Our emails have no tracking pixel, and we do not track opens. We do not rewrite links to count clicks.

**17.7** The button in an invitation email carries a sealed code that names your record and the email. It lets us link your sign-up to the right record. We record nothing when the page opens. We record it when you press a sign-in button there.

**17.8** The unsubscribe link carries your address in sealed form and does not expire. Anyone who has the link can change your email choices, so do not post it.

**17.9** We never email a person because a Creator gave us their address. Creators share their own invite links.

**17.10** Every marketing email shows our postal address and an unsubscribe link.

## 18. Who receives your data

**18.1** These companies receive data from us or on our behalf.

| Company            | What it does for us                                                               | What it gets                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| DigitalOcean       | Hosts our site, database, files and backups                                       | Everything we store. Bank details and the text of email replies are encrypted inside the database                                       |
| Stripe             | Takes payments, works out tax, checks for fraud, and handles refunds and disputes | Your email address, the Game, the price, the Order number, and what you type on its payment page. In a dispute, the proof in clause 8.4 |
| Resend             | Sends our email, tells us about bounces and spam reports, and receives replies    | Your email address, the content of each email, and your replies                                                                         |
| Anthropic          | Runs the AI in section 13                                                         | The text listed in clause 13.1                                                                                                          |
| Cloudflare         | Checks for bots on the notify-me form and the sign-in code form (Turnstile)       | Your IP address and technical signals from your browser                                                                                 |
| Sentry             | Collects error reports from our servers                                           | The error, where it happened and a request number. No IP address, cookies or form contents                                              |
| Twitch             | Sign-in, live status, categories and titles, and its player on Creators' pages    | That you sign in to StreamerPay, and which channels we ask about. From visitors who load its player, what Twitch collects itself        |
| Google and YouTube | Sign-in, channel and video details                                                | The same                                                                                                                                |
| Our bank           | Pays Creators                                                                     | Your payout name, bank details, country and amount                                                                                      |
| Our accountant     | Files our taxes and checks our books                                              | Sales, tax, refund and payout records                                                                                                   |
| Our lawyers        | Advise us and act for us in a dispute or a claim                                  | What that matter needs                                                                                                                  |

**18.2** DigitalOcean, Resend, Anthropic, Cloudflare, Sentry and our accountant work for us and follow our instructions. Stripe does so for part of its work. Stripe, Twitch, Google, our bank, the card networks and our lawyers also decide some things themselves, and their own policies cover those.

**18.3** We do not sell your data. We do not share it so that others can advertise to you.

**18.4** We give data to a court, the police or another authority when a law requires it, or when we need to report a crime or defend a legal claim. Our lawyers see what they need for that. We give only what is needed, and we tell you first if the law lets us.

**18.5** If we sell or merge the business, the new owner gets the data it needs to keep running StreamerPay. It must follow this policy. We tell account holders at least 30 days before it happens.

**18.6** Chat bots such as Nightbot and StreamElements fetch public text from us. We do not send them data about Buyers.

**18.7** Cloudflare's check runs out of sight. Its Turnstile Privacy Addendum says what Cloudflare collects for it and what it does with that: https://www.cloudflare.com/turnstile-privacy-policy/.

## 19. Where your data goes

**19.1** Our servers, our database and its weekly backups are in DigitalOcean's Amsterdam region, in the Netherlands.

**19.2** We are in {{company.country}}, and our founders open the data from there. Some companies in clause 18.1 are based in the United States or use staff and servers in other countries.

**19.3** When data leaves the European Economic Area or the United Kingdom, we protect it in one of the ways the law accepts. That is either a decision that the other country protects data well enough, or standard contract terms approved for this purpose. You can ask us which one applies, and for a copy.

## 20. How long we keep data

**20.1** The tables above give a period for each kind of data. When a period ends, we delete the data, or we remove what links it to you.

**20.2** We keep Orders, refunds, disputes, commission, payouts and invites for as long as tax and accounting law in {{company.country}} requires. Our accountant sets that period. We cannot delete these records earlier, even if you ask.

**20.3** Backups hold copies of our database. We use them only to repair a failure. Data that we deleted can stay in a backup for up to 90 days. If we ever restore a backup, we delete that data again. So that we can, we keep a list of the accounts that were closed since: their numbers and when it was, and nothing else. A second list has the addresses that came onto our do-not-email list since, with the reason, the day and which kinds of email they turned off or on, so that a restored backup never makes us write to you again.

**20.4** A Code is never deleted and never given to someone else after it has earned credit, because links in old videos must keep working. Since a Code is usually a channel name, that name stays with us after an account is closed. The same goes for the name in your page's web address.

**20.5** The do-not-email list stays as long as we send email. If we deleted your address from it, we could email you again by mistake. We keep only your simplified address, the reason, where it came from, the date, and which kinds of email you turned off or on.

**20.6** We keep totals, such as the number of visits per Code. They say nothing about a visitor. For a Creator they are still personal data, because a Code is usually a channel name. The same is true for the list of milestones, which we keep under a random number. When a Creator account closes, we keep both for 24 months. Then we delete them, or merge them into totals for all Creators.

**20.7** We can keep data longer if we need it for a legal claim, an open dispute or an investigation. We keep only what that needs, and delete it when it ends.

**20.8** We never delete the log of what our founders and our software did in the console, or the record of holds on money. An entry can hold your account number, your Code and the reason for a decision about you. A case that a founder had to decide, such as a flagged Order or a refund under review, stays with its evidence for 24 months after the decision.

## 21. How we protect data

**21.1** We protect your data in these ways:

- (a) All traffic to StreamerPay is encrypted.
- (b) Bank details and the text of email replies are encrypted in the database with AES-256-GCM. The keys are kept outside the database.
- (c) There are no passwords. Buyers use a one-time code, Creators sign in with Twitch or Google, and founders use passkeys.
- (d) Session tokens, sign-in codes and overlay links are stored only as hashes, so a copy of the database cannot be used to sign in.
- (e) Founders' sessions end after 30 minutes without use, and after 12 hours at most.
- (f) Every action in our console is logged with who did it, and logs cannot be changed.
- (g) New bank details need a new Twitch or Google sign-in and a confirmation by email. A change does not count without it, and first bank details count without it only after 7 days. We hold the next payout for 7 days after a change. When another Twitch or Google account signs in to yours, we tell you by email and in your dashboard.
- (h) We use two-factor sign-in on every company account that can reach your data.
- (i) We limit how many tries a person can make, and check for bots.

**21.2** No system is perfectly safe. If a security problem is likely to put you at real risk, we will tell you without undue delay, and we will tell the authorities as the law requires.

**21.3** If you find a security problem, write to {{company.privacy_email}}.

## 22. Your rights

**22.1** You have these rights, wherever you live:

- (a) to know what we hold about you and to get a copy;
- (b) to have wrong data corrected;
- (c) to have data deleted, except what we must keep (clause 20.2);
- (d) to get the data you gave us in a file that other software can read;
- (e) to object to a use that rests on our interest;
- (f) to ask us to pause a use while we look into a problem;
- (g) to take back consent;
- (h) to have a person look at a decision made by software (clause 12.2).

**22.2** How to use them:

| You are                                | Copy of your data                                                                                                  | Deletion                                       | Other rights                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | ---------------------------------- |
| A Creator                              | Settings, "Export my data". You get a JSON file with your profile, Codes, channels, content and messages           | Settings, "Delete account"                     | Write to {{company.privacy_email}} |
| A Buyer                                | Account page, "Export my data". You get a JSON file with your account, Orders, Games, devices and support messages | Account page, "Delete account"                 | Write to {{company.privacy_email}} |
| Someone on a notify-me list            | Write to {{company.privacy_email}}                                                                                 | Write to us, or unsubscribe to stop the emails | Write to {{company.privacy_email}} |
| A streamer who filled in our form      | Write to {{company.privacy_email}}                                                                                 | Write to us, or unsubscribe to stop the emails | Write to {{company.privacy_email}} |
| A visitor or player without an account | Write to {{company.privacy_email}}                                                                                 | Write to {{company.privacy_email}}             | Write to {{company.privacy_email}} |

**22.3** The export file does not hold everything. It leaves out, for example, fraud checks, IP hashes and a Creator's payout details. Write to us if you want the rest. We leave out only what the law lets us leave out, such as other people's data.

**22.4** We answer within 1 month. If a request is complex we can take up to 2 more months, and we tell you why within the first month. It is free. We may ask you to sign in or to write from the address we hold, so that we do not give your data to someone else.

**22.5** You can object to any use that rests on our interest. We stop unless we have a strong reason to go on, such as stopping fraud. If you object to marketing emails, we always stop.

**22.6** Some data cannot be found from your name or email. An example is a visit through a link. It has no name, email address or device ID, so we cannot tell which visits were yours.

**22.7** Using a right does not cost you your Code, commission, refund or Games, with one exception. If you ask us to delete your account, your use of it ends, and with it your library or your Code (section 23). You can also ask us to delete other data and keep the account.

## 23. Closing your account

**23.1** When you delete your account, you are signed out everywhere at once. We finish deleting within 30 days, apart from backups (clause 20.3) and payment messages from Stripe (clause 8.2). If you are a Creator with money waiting, or a Buyer with an open refund or dispute, we keep your email address until that is settled. We delete it within 30 days after that.

**23.2** If you are on the do-not-email list, you stay on it in every case (clause 20.5). For everything else, this is what goes and what stays:

| You are   | Deleted                                                                                                                                                                                                                                                                                        | Kept, and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Creator | Your email address and channel name on your account, settings, live status, streams, videos, dashboard sightings, overlay link, messages, the Twitch and YouTube notices, our founders' notes, what we took off your page and why, the facts about your channel, and your record from our form | Sales, payouts, payout name and bank details (clause 20.2). Your email address, until your final payout has arrived (clause 23.1). Your Code and the name in your page's web address (clause 20.4). The record of who invited you (clause 20.2). The ID of your Twitch or Google account (clause 23.3). The terms you accepted. Our notices about our terms or your account (clause 7.8). The totals and milestones in clause 20.6. The records in clause 20.8. If you came from our form, a keyed hash of your simplified address for 12 months (clause 10.9) |
| A Buyer   | Your email address, sessions, devices, playtime, crash reports, support messages and the record of our emails to you                                                                                                                                                                           | Orders, refunds and disputes, without your email address (clause 20.2). Payment messages from Stripe, which can hold your name and email address, for up to 90 days (clause 8.2). Your email address, until an open refund or dispute is settled (clause 23.1). The terms you accepted. The records in clause 20.8                                                                                                                                                                                                                                             |

**23.3** If you are a Creator, we keep the ID of the Twitch or Google account you signed in with. It stops anyone else from taking over your closed account and its Code, and it lets you come back. If you closed the account yourself, sign in again with the same Twitch or Google account. You then get back your Code, your page name and the other records that we kept (clause 23.2). What we deleted stays deleted. If you do not press "I agree" within 90 days of coming back, the account closes again as before. If we closed your account, write to us if you want to come back.

**23.4** If you delete a Buyer account, you lose your library. You cannot download or activate the Games again. A device that is already activated works until its offline licence ends, which is 30 days at most. Section 21 of the Buyer Terms has the details. If you are also a Creator and close only your Creator account, you keep the Games you bought, and we keep the data in section 8 that your library needs.

**23.5** Section 30 of the Creator Terms says what happens to money that is still waiting, and to your Code, when you close a Creator account.

## 24. Children

**24.1** StreamerPay is not made for children under 13, and we do not knowingly collect their data. We do not ask your age.

**24.2** You must be at least 18 to have a Creator account or to buy a Game. The Creator Terms (section 3) and the Buyer Terms (section 3) say this. A parent or guardian can buy a Game in their own account and let a child play it. If you are too young to agree to the use of your data alone in your country, a parent or guardian must agree for you.

**24.3** If you are a parent and think your child gave us data, write to {{company.privacy_email}}. We will delete it unless a law makes us keep it.

## 25. Changes to this policy

**25.1** Each version has a number and a date at the top. We keep older versions and send you one if you ask.

**25.2** If a change matters to you, for example a new use or a new company that gets your data, we tell account holders by email or at sign-in at least 30 days before it starts. Small fixes, such as a clearer sentence, start when we publish them.

**25.3** We will not use data we already have for a new and unrelated purpose without telling you first, and asking you where the law says so.

## 26. Complaints

**26.1** Please write to {{company.privacy_email}} first. We want to fix it. We answer within 1 month.

**26.2** You can also complain to the data protection authority where you live, where you work, or where the problem happened. You do not have to write to us first.

## 27. Contact

**27.1** For anything about your data, write to {{company.privacy_email}}. For anything else, write to {{company.contact_email}}. Our postal address is {{company.legal_name}}, {{company.postal_address}}, {{company.country}}.

**27.2** This policy applies from {{effective_date}}. You can always read the current version at {{site.origin}}.
