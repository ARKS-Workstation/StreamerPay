-- LG.3: whatever asks for the orders of a buyer read every order there is: each step of the checkout, each
-- of Stripe's messages about a payment, refund requests, support and the check of who invited whom. The
-- unique index covers only the orders that stand.
CREATE INDEX orders_buyer ON orders (buyer_user_id, game_id);
