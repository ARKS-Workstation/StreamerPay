---
document: cookies
title: Cookie and Device Notice
version: '0.1.0-draft'
status: draft
updated: '2026-12-24'
summary: Every cookie, browser record and game file that StreamerPay stores on your device, what each one is for, how long it lasts, and how to say no to it.
---

## 1. What this notice covers

**1.1** This notice lists what we store on your device and what we read from it. It covers our website and store, our emails, our stream overlay and our Games. "We", "us" and "our" mean {{company.legal_name}}, the company that runs StreamerPay and sells the games.

**1.2** Words with a capital letter, such as Creator, Buyer, Code, Game and Order, mean the same here as in section 3 of the Privacy Policy. The Privacy Policy also says what we keep on our own servers, who receives it and what your rights are.

**1.3** We use three kinds of storage:

- (a) A cookie is a small text that a website asks your browser to keep and send back with each request.
- (b) Browser storage is a small record that a page keeps in your browser. It is not sent to us by itself.
- (c) A game file is a file that a Game keeps on your computer.

**1.4** We say "necessary" when something you asked for would not work without the storage. We say "setting" when it only remembers a choice or makes a page nicer to use.

> [LAWYER] Is this split into "necessary" and "setting" good enough? This matters because the law in the EU and the UK asks for consent before storing or reading anything on a device, unless it is strictly necessary for the service a person asked for. The rules we have in mind are the ePrivacy Directive, Article 5(3), and UK PECR, regulation 6. This is from general knowledge and not checked. The decision memo docs/legal/cookie-and-device-id-decision.md goes through every item.

## 2. The short version

**2.1** We have no advertising cookies and no analytics cookies. We do not follow you to other websites.

**2.2** We use cookies to keep you signed in, to protect sign-in, to keep a Creator's Code while you shop, to remember your settings, and to stop fraud.

**2.3** Only we can read our cookies. They work on our site alone.

**2.4** Our Games keep an install number, your licence and data waiting to be sent. They do not read your computer's hardware serial numbers.

**2.5** Some parts of our site come from other companies: a bot check on two forms, and Twitch's player on a live Creator's page. Section 5 covers them.

## 3. Cookies we set

**3.1** This table lists every cookie that comes from us.

| Cookie            | What it is for                                                                                                                                 | What it holds                                                                                                 | When we set it                                                                        | How long it lasts                                                                   | Kind                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------ |
| __Host-sp_session | Keeps you signed in                                                                                                                            | A random token. It says nothing about you by itself                                                           | When you sign in                                                                      | Until you sign out, until you have not used the site for 7 days, or 30 days at most | Necessary                |
| __Host-sp_sign_in | Makes sure that the browser that comes back from Twitch or Google is the one that started the sign-in                                          | A random number                                                                                               | When you press a sign-in button                                                       | Until you come back signed in, or 10 minutes at most                                | Necessary                |
| Code cookie       | Keeps the Code from the link you opened, so that you see the discount and get it at checkout                                                   | The Code, whether it came from a link or you typed it, and any tag in the link. No number that identifies you | When you open a link with a Code, or type one                                         | Until you press "Remove code" or close your browser                                 | Necessary                |
| Device ID cookie  | Helps us see when a Creator buys with their own Code, when one person poses as several Buyers, and when visits to a link are the Creator's own | A random number for this browser                                                                              | When you open a Creator's link, open your dashboard as a Creator, or start a checkout | 90 days                                                                             | Necessary, to stop fraud |
| sp_theme          | Remembers if you chose the dark theme, the light theme or your system's theme                                                                  | One word: dark, light or system                                                                               | Only when you choose a theme                                                          | 1 year                                                                              | Setting                  |
| sp_motion         | Remembers if you want less movement on the pages                                                                                               | One word: system, reduce or full                                                                              | Only when you choose this setting                                                     | 1 year                                                                              | Setting                  |
| tz                | Shows dates and times in your time zone                                                                                                        | The name of your time zone, for example Europe/Stockholm                                                      | When you first open the site, and again if your time zone changes                     | 1 year                                                                              | Setting                  |

> [OWNERS] What will the Code cookie and the Device ID cookie be called, and how long will each one last? This matters because people must be able to find them in their browser, and neither is built yet (tasks M1a.29b and M1a.30). The plan says that the Code is "kept in the session" (6.1), so the draft assumes that the Code cookie ends when the browser closes. The plan gives no lifetime for the device ID; the draft assumes 90 days, like the visit records.

> [OWNERS] Does our host add a cookie of its own? This matters because this table must be complete. We believe that DigitalOcean's App Platform runs behind Cloudflare's network, which can set a bot-protection cookie. This cannot be seen from the code. The draft assumes that there is none; check it on the staging site.

> [LAWYER] Can we set the Device ID cookie without asking, on the ground that it is needed to stop fraud? This is the main open question. It matters because the cookie recognizes a browser over time, and on a Creator's link it is set before the visitor has asked for anything. The draft describes the plan as it stands (10.6, 10.3, 13). The decision memo recommends setting it only on the dashboard and at checkout, and section 9 of the memo has the replacement text.

> [LAWYER] Is the Code cookie necessary, or does it need consent because it also decides which Creator is paid? This matters because regulators often treat affiliate cookies as optional. The draft says necessary: the visitor opened a discount link, sees the Code on the page and can remove it, and only the Code on the Order pays anyone.

> [LAWYER] Can we set the time zone cookie before the visitor chooses anything? This matters because nobody asks for it, and the site works without it. The draft describes what the code does today. The decision memo recommends setting it only for people who are signed in.

**3.2** Scripts in a page cannot read the two sign-in cookies. Your browser sends all our cookies only over an encrypted connection, and only to our site.

**3.3** The Device ID cookie holds a random number that we make. We do not build it from your fonts, screen, hardware or other features of your browser. In the records of visits and dashboards we keep only a hash of it.

> [OWNERS] Will Orders also store a hash of the device ID instead of the number itself? This matters because the Orders table has a plain device_id field, while visits and dashboard sightings use hashes. The draft names only the places where the design already uses a hash.

**3.4** We do not use a cookie for invites. If a Creator invites you, their Code travels in the web address of the sign-up page and in the sealed message we send with you to Twitch or Google.

**3.5** The Code cookie does not pay anyone. A Creator earns commission only if the Code is on your Order when you pay.

## 4. Browser storage

**4.1** Our site keeps one kind of record in your browser's storage:

| Record            | What it is for                                                                         | What it holds                                                                           | When we set it                     | How long it lasts                   | Kind    |
| ----------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------- | ------- |
| Last-seen figures | On a Creator's dashboard, lets a number count up from what it was when you last looked | For each figure, such as your cleared balance, the last amount that this browser showed | When a Creator opens the dashboard | Until you clear your browser's data | Setting |

**4.2** These records stay in the browser after you sign out. They show amounts of money. If other people use the same computer, clear your browser's data for our site after you sign out.

> [OWNERS] Can we drop this record, or delete it at sign-out? This matters because it leaves a Creator's balance readable on a shared computer, for a visual effect only. The draft describes the design as it stands (design 6.2). The decision memo recommends keeping the last-seen figure on our servers instead.

**4.3** Buyers and visitors have no such record.

## 5. Parts from other companies

**5.1** Some pages show or open something from another company. That company can then store or read data on your device, under its own policy.

| Company                | Where                                                                                   | What it is for                                                    | What it can do on your device                                                                | Its policy                                    |
| ---------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Cloudflare (Turnstile) | The notify-me form on a Game's page, and the form where a Buyer asks for a sign-in code | Checks that a person sends the form, not a bot. You see no puzzle | Runs a script that reads technical details of your browser, and can store data for the check | https://www.cloudflare.com/privacypolicy/     |
| Twitch                 | A Creator's page, only while that Creator is live on Twitch                             | Shows the live stream                                             | Sets Twitch's own cookies and storage                                                        | https://www.twitch.tv/p/legal/privacy-notice/ |

> [LAWYER] Do we need consent before Turnstile runs? This matters because it reads data from the browser. The draft says it is necessary for security. The decision memo recommends loading it only when someone starts to fill in the form.

> [LAWYER] What does Turnstile store, and does Cloudflare ask us to link a special notice for it? This matters because the table must be exact. We believe that Turnstile stores nothing lasting unless an extra option is on, and that Cloudflare has a Turnstile privacy addendum. Not checked. The web addresses in this table also need checking.

**5.2** Turnstile runs only on pages that have one of those two forms.

**5.3** The Twitch player loads when you open the page of a Creator who is live. If you do not want that, block Twitch's cookies in your browser, or open the Game's page instead of the Creator's page.

> [LAWYER] Must the visitor press a button before the Twitch player loads? This matters because Twitch can set cookies that our visitor did not ask for. The draft describes the plan (9.9), which loads it at once. The decision memo recommends a "Play stream" button, as we already plan for trailers.

**5.4** Trailers play from our own files, and only after you press play. Our fonts also come from our own site.

**5.5** When you pay, you go to Stripe's page. When you sign in as a Creator, you go to Twitch's or Google's page. Those pages set their own cookies, on their own sites. We cannot read them.

## 6. What our Games keep on your computer

**6.1** This table lists what our Games store in addition to the Game itself and your saved games.

| Item                                   | What it is for                                                    | What it holds                                                                                         | How long it stays                                                                                | Kind           |
| -------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------- |
| Install ID                             | Lets us count devices. You can use 3 at once                      | A random number made when the Game is installed                                                       | Until you remove the Game's data                                                                 | Necessary      |
| Your licence                           | Lets you play, also offline                                       | A signed file with the Game, the kind of copy, the install ID and an end date. A second key renews it | Offline for up to 30 days. It renews by itself when you are online and it is more than 1 day old | Necessary      |
| Latest update number                   | Stops someone from giving you an older, unsafe version            | A number                                                                                              | Until you remove the Game's data                                                                 | Necessary      |
| Waiting data                           | Keeps play sessions, chapters and crash logs until you are online | What section 9 of the Privacy Policy lists                                                            | Until it is sent, or 30 days at most                                                             | See clause 6.3 |
| Badge settings, only in a Creator copy | Shows the Creator's Code in the corner of the screen              | Position, size and whether it is on                                                                   | Until the Creator changes it or removes the Game's data                                          | Setting        |

> [OWNERS] Does the Game store the badge settings on the computer, or only ask our servers for them? This matters because the table must be exact. The plan (8.2, 9.6) sends them from our servers and adds a key to hide the badge in the Game. The draft assumes that the Game keeps a copy so the badge works offline.

**6.2** On Windows and Mac, the Game keeps the licence in the protected storage of your system where that is possible. Otherwise it is in an encrypted file that works only for this installation.

**6.3** The Game reads and sends these things:

- (a) Play sessions, with a signal every 60 seconds. Our change-of-mind refund depends on them, so they are necessary.
- (b) The chapters and checkpoints that you reach. They help us follow a Creator's series.
- (c) After a crash, the Game's own log file, the next time you start the Game. It helps us fix faults and check refund requests.
- (d) Your computer's name, once, when you activate a device. You see it on our site so that you know what you approve.

> [LAWYER] Do chapters and crash logs need consent? This matters because the Game sends them from the player's computer and plays fine without them. The draft gives information only, because the plan has no switch, and the draft Game Licence (section 9) does the same. The decision memo recommends asking about crash logs and sending chapters only from Creator copies.

**6.4** Removing the Game with your system's uninstaller can leave these files behind. You can delete the Game's data folder yourself. The next installation then counts as a new device.

> [OWNERS] Will each Game's uninstaller remove this data, and where is the folder? This matters because people need to know how to delete it. The plan does not say. The draft assumes that some files can stay behind.

## 7. Emails, overlay and chat commands

**7.1** Our emails have no tracking pixel. We do not track whether you open an email.

**7.2** Some email apps load our two fonts from our site when they show an email. The request is the same for everyone, so it does not tell us who opened what.

**7.3** The buttons in our invitation emails and the unsubscribe links carry a sealed code that names the email or your address. Section 17 of the Privacy Policy explains this.

**7.4** Our stream overlay runs in a Creator's streaming software. It sets no cookies. Its secret address stays inside that software and never appears in our logs.

> [OWNERS] Will the overlay keep its short-lived pass in memory only? This matters because clause 7.4 says that it sets no cookies. The overlay is not built yet, and the plan (9.7) does not say where it keeps the pass. The draft assumes memory only.

**7.5** Chat commands are fetched by a chat bot, not by your browser. They store nothing on your device.

## 8. What we do not do

**8.1** We do not use:

- (a) advertising or social media cookies;
- (b) analytics tools from other companies;
- (c) hidden images that report back;
- (d) browser fingerprinting, which means recognizing you from the features of your device;
- (e) cookies that work on other companies' sites.

**8.2** Some browsers send a signal that asks sites not to track or not to sell data, such as Global Privacy Control. We do neither, so nothing changes when we get it.

> [LAWYER] Is this enough for signals like Global Privacy Control? This matters because some US states make sites respect them. The draft assumes that a site that does not sell or share data has nothing to switch off. Not checked.

## 9. IP addresses

**9.1** Your internet connection sends your IP address with every request. We do not store the address. We keep a scrambled code made from it in a few places, and we change the key every month. Section 10 of the Privacy Policy explains this.

## 10. Your choices

**10.1** You can see, block and delete our cookies and browser storage in your browser's settings. You can do this for our site alone. We do not stop you from reading any page if you do.

**10.2** This is what changes:

| If you block or delete | What happens                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| __Host-sp_session      | You are signed out. You cannot sign in, buy, open your library or open your dashboard while it is blocked       |
| __Host-sp_sign_in      | You cannot sign in with Twitch or Google                                                                        |
| Code cookie            | The discount from a link is lost when you go to another page. Open the link again, or type the Code at checkout |
| Device ID cookie       | Nothing changes for you. We make a new number at your next visit unless you block it                            |
| sp_theme and sp_motion | The site goes back to the dark theme and your system's movement setting                                         |
| tz                     | Dates show in the UTC time zone until the cookie is set again                                                   |
| Last-seen figures      | Numbers on the dashboard do not count up the first time                                                         |
| Cloudflare's check     | You cannot send the two forms in clause 5.1. Write to us and we will help you                                   |
| Twitch's cookies       | The player may not work. The rest of the page does                                                              |
| A Game's files         | You need to activate the Game again. Play sessions that were not sent are lost                                  |

**10.3** Sign out to delete the sign-in cookie at once. Press "Remove code" to delete the Code cookie at once.

## 11. Why you see no cookie banner

**11.1** We show no banner, because we use no advertising or analytics cookies. The table in clause 3.1 says which cookies are necessary and which only remember a setting.

**11.2** If we ever want to use a cookie that needs your yes, we will ask first. "No" will be as easy to choose as "yes", and the site will work either way.

> [LAWYER] Can the site open without a consent banner? This matters because the answer decides what must be built before sign-ups open (task M1a.44). The draft says yes, on the grounds in the decision memo. If the plan stays as it is for the Device ID cookie on links, the time zone cookie, the last-seen figures and the Twitch player, that answer is weaker than with the memo's changes.

## 12. Changes

**12.1** Each version has a number and a date at the top. When we add a cookie or change what one does, we update this notice before we start. If the change matters to you, section 25 of the Privacy Policy says how we tell you.

## 13. Contact

**13.1** For questions about this notice, write to {{company.privacy_email}}. Our postal address is {{company.legal_name}}, {{company.postal_address}}, {{company.country}}.

**13.2** This notice applies from {{effective_date}} to our store, our other services and our Games. You can always read the current version at {{site.origin}}.
