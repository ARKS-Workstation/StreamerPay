---
document: withdrawal
title: Withdrawal Wording
version: '0.1.0-draft'
status: draft
updated: '2026-12-24'
summary: The exact words we show buyers in the EU and the UK about their 14-day right to withdraw, with a form they can use.
---

## 1. About this wording

**1.1** The law gives consumers in the European Union (EU) and the United Kingdom (UK) 14 days to withdraw from an online contract. This document holds the words that we use for that right, before you pay, in your receipt and afterwards. It applies from {{effective_date}}, and it is part of the contract in the Buyer Terms.

**1.2** The words with a capital letter mean the same here as in section 2 of the Buyer Terms. "We", "us" and "our" mean {{company.legal_name}}, the company that runs StreamerPay and sells the games.

**1.3** This table shows where each text appears.

| Section | Text                                    | Where you see it                                                 |
| ------- | --------------------------------------- | ---------------------------------------------------------------- |
| 2       | The checkbox                            | On the checkout summary, before you pay                          |
| 3       | The order button                        | On the checkout summary, at the button that takes you to payment |
| 4       | The receipt confirmation                | In the receipt that we email you after you pay                   |
| 5       | Information about the right to withdraw | Linked next to the checkbox, and printed in the receipt          |
| 6       | How to withdraw in your library         | In your library, at the Game                                     |
| 7       | The withdrawal form                     | Printed in the receipt, and here                                 |

**1.4** This wording is about the right to withdraw only. You have more ways to get your money back. The Refund Policy explains them all.

> [LAWYER] Should buyers in Iceland, Liechtenstein and Norway see this wording too? As the drafter recalls, they follow the same EU consumer rules. The build plan speaks only of the EU and the UK, and the draft follows it. To check: whether Directive 2011/83/EU applies there through the European Economic Area. Not verified in this draft.

> [OWNERS] How will the checkout know that a buyer lives in the EU or the UK? The checkbox comes before the payment page, where the buyer gives an address, and the build plan does not say what to use. A wrong guess means that the buyer keeps the full right to withdraw even after playing. The draft assumes that you show the checkbox when the location is in the EU or the UK or is not clear.

## 2. The checkbox

**2.1** I want the download to be available now, before my 14 days to withdraw are over. I understand that I lose my right to withdraw as soon as the download starts.

> [LAWYER] Does clause 2.1 meet the conditions for ending the right to withdraw early? As the drafter recalls, EU and UK law ask for the buyer's express agreement to start now, and for the buyer to accept that the right is lost. One checkbox for both may be enough, or two may be needed. The draft uses one checkbox, not ticked in advance, because the build plan describes one. To check: Directive 2011/83/EU, Article 16(m), and regulation 37 of the UK Consumer Contracts Regulations 2013. Not verified in this draft.

**2.2** You can still get a refund under our Refund Policy: within 14 days, if you have played for less than 2 hours.

**2.3** Tick the box to continue. We sell the Game for immediate download only.

> [LAWYER] May we make this checkbox a condition of buying? The build plan does not let an EU or UK buyer continue without ticking it. The alternative is to let the buyer wait 14 days for the download. The draft assumes that it may be required. To check: Directive 2011/83/EU, Article 16(m), and Directive 93/13/EEC on unfair terms. Not verified in this draft.

> [OWNERS] Can the checkout page use these three texts exactly as they are? Clause 2.1 is the label of the checkbox. Clause 2.2 is the line under it, with a link to the Refund Policy and to section 5. Clause 2.3 is the message when someone tries to continue without ticking. The time of the tick is stored with the Order, so the words on the page must match the version of this document.

## 3. The order button

**3.1** Continue to payment

**3.2** Nothing is charged yet. On the next page you see the tax and the total. When you press the pay button there, you place your Order and must pay that total.

> [LAWYER] Is the pay button on Stripe's page clear enough to make a binding order in the EU? As the drafter recalls, the button that places an order must itself say that the buyer has to pay, and only the words on the button count. The button in clause 3.1 is ours. The last button belongs to Stripe, and we have not checked how it reads in each language. The draft assumes that it says "Pay" or the same in the buyer's language. To check: Directive 2011/83/EU, Article 8(2), and Court of Justice case C-249/21. Not verified in this draft.

## 4. The receipt confirmation

**4.1** When you placed this Order, you ticked a box at checkout. With it you asked us to make the download available straight away, before your 14 days to withdraw were over. You also accepted that you lose your right to withdraw as soon as the download starts. We stored the date and time of your choice with your Order.

**4.2** If you have not started the download, you can still withdraw until the end of the 14th day after the day of this Order. Open your library and press "Request refund", or write to {{company.contact_email}}. The information about your right to withdraw and a form are part of this receipt.

**4.3** Even after the download has started, you can still change your mind under our Refund Policy: within 14 days of your payment, if you have played for less than 2 hours.

> [LAWYER] What must the receipt email contain in full, and what may be a link? As the drafter recalls, the confirmation must reach the buyer in a form that they can keep, and a link to a web page may not count. If we do not confirm properly, the right to withdraw may not end at all. The draft assumes that sections 4, 5 and 7 are printed in the email, and that the Buyer Terms are attached or included. To check: Directive 2011/83/EU, Articles 8(7) and 16(m). Not verified in this draft.

## 5. Information about your right to withdraw

**5.1** You have the right to withdraw from this contract within 14 days without giving any reason. You have this right if you live in the EU or the UK and buy as a consumer.

**5.2** The 14 days start on the day after the contract is made. The contract is made when we confirm your payment. The 14 days end at the end of the last day.

> [LAWYER] What happens if the last day is a weekend or a public holiday? As the drafter recalls, under EU rules the period then runs to the end of the next working day. The draft leaves this out to stay close to the official model text. A buyer should not lose a day because of it. To check: Regulation (EEC, Euratom) No 1182/71, Article 3(4). Not verified in this draft.

**5.3** To withdraw, tell us clearly that you have decided to do so. You can do this in any of these ways:

- (a) open your library, find the Game and press "Request refund";
- (b) send an email to {{company.contact_email}};
- (c) send a letter to {{company.legal_name}}, {{company.postal_address}}.

**5.4** You can use the form in section 7, but you do not have to.

**5.5** You are in time if you send your message before the 14 days are over. It does not have to reach us by then.

**5.6** Your right to withdraw ends early, as soon as the download starts, if all of these are true:

- (a) at checkout you asked us to make the download available before the 14 days were over;
- (b) you accepted that you lose your right to withdraw when the download starts;
- (c) we confirmed both of these in your receipt.

**5.7** The download starts when you press Download in your library and the Game's file begins to transfer. Buying the Game, opening your library or getting the receipt does not start it. If the file never began to transfer because of a fault, the download has not started.

> [LAWYER] Is the start of the download the right moment, or is it enough that the Game is ready in the library? The build plan says that the right ends once the download starts. Our records show when a download link was given out, which is almost the same moment. The draft uses the start of the download, because it is the clearer and fairer point for the buyer. To check: Directive 2011/83/EU, Article 16(m), on when performance has begun. Not verified in this draft.

**5.8** If we did not show you the checkbox, or you did not tick it, your right to withdraw lasts for the full 14 days, even if you have downloaded or played the Game.

**5.9** If you withdraw, we pay back everything that you paid us for the Order, including tax. We do this without delay, and at the latest 14 days after the day on which you told us. We use the card that you paid with. We charge you nothing for it.

**5.10** After you withdraw, your licence for the Game ends. Stop using the Game and delete any copy that you have.

**5.11** If your right to withdraw has ended, you may still have a right to a refund:

- (a) under the Refund Policy, within 14 days of your payment, if you have played for less than 2 hours;
- (b) under the law, if the Game is faulty or not as described.

> [LAWYER] Does this section replace the official model instructions, or should we use those word for word? As the drafter recalls, the EU and the UK each publish a model text, and using it exactly protects the seller. The UK text speaks of a right to cancel, not to withdraw. The draft follows its order and content in plainer words. If the exact text is safer, use it here and keep clauses 5.6 to 5.8 and 5.11 as additions. To check: Directive 2011/83/EU, Annex I(A), and Schedule 3 to the UK Consumer Contracts Regulations 2013. Not verified in this draft.

## 6. How to withdraw in your library

**6.1** Open your library, find the Game and press "Request refund". If you have not started the download, you do not need to give a reason and no one has to approve it.

**6.2** We show you which Order you are ending and what you get back. When you confirm, you have withdrawn.

**6.3** We email you a confirmation with the Order ID, the amount, and the date and time when you withdrew. Keep it.

**6.4** The button stays in your library for as long as you can withdraw.

> [LAWYER] Do we need a button with fixed words such as "Withdraw from contract here", followed by a second button "Confirm withdrawal"? As the drafter recalls, a change to the EU consumer rules asks online sellers for this from June 2026, whenever a right to withdraw exists. Our button says "Request refund". The draft describes that button. If the law needs other words, add a second button for EU buyers. To check: Directive 2011/83/EU, Article 11a, added by Directive (EU) 2023/2673. Not verified in this draft.

> [OWNERS] If the lawyer says yes to a withdrawal button, are you happy to add it to the library page? The build plan has only the refund button. The change would be one more button, a step to confirm, and an email that shows the date and time of the withdrawal. The draft describes only the refund button, and it already promises the date and time in clause 6.3.

## 7. The withdrawal form

**7.1** Fill in and send this form only if you want to withdraw from the contract. Send it to {{company.contact_email}}, or by post to {{company.legal_name}}, {{company.postal_address}}.

**7.2** I give notice that I withdraw from my contract for the supply of this Game:

- (a) Name of the Game: ....................
- (b) Order ID, if you have it: ....................
- (c) Date of the Order: ....................
- (d) Email address of my account: ....................
- (e) My name: ....................
- (f) My address: ....................
- (g) Date of this notice: ....................
- (h) My signature, only if you send this form on paper: ....................

**7.3** You do not have to give a reason. Lines that you leave empty do not make your notice invalid, as long as we can tell which Order you mean.

> [LAWYER] Does the form have to follow the official model exactly? As the drafter recalls, the model asks for the name, the address, the date and what was ordered. The draft has all of these and adds the Order ID and the account's email address, marked so that no one must fill them in. We do not otherwise ask for a buyer's name or street address, so you may prefer to make those lines optional. To check: Directive 2011/83/EU, Annex I(B). Not verified in this draft.
