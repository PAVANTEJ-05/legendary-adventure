-- Sound effects and Music launch price and OpenRouter budget (operator script).
-- Run as the migration owner after migration 0024 and the runtime grants, with
-- the monthly OpenRouter cap in US dollars:
--   psql "$DIRECT_OWNER_URL" -X -v ON_ERROR_STOP=1 -v openrouter_budget_usd=30 \
--     -f backend/scripts/sfx-music-pricing.sql
-- It is safe to run again:
--   - It adds the sfx and bgm rules and their launch prices only when missing,
--     then makes them the only enabled sfx and bgm rules.
--   - It adds the openrouter provider control (enabled) only when missing, so a
--     paused provider stays paused.
--   - It adds a provider budget row for this month and the next 11 months with
--     the given cap. A month that already has a row keeps its cap; to change one,
--     UPDATE provider_budgets.
-- The same script prices a local database (no rules are seeded for sfx/bgm):
--   - 2200 credits per output minute;
--   - fixed holds of 30 s (SFX, 1100 credits) and 45 s (Music, 1650 credits);
--   - 160 000 micro-USD per minute ($0.15 plus OpenRouter's 5.5% fee, rounded up);
--   - Each job holds the expected cost of its held length in the budget; a
--     longer clip commits its real cost (operator, 2026-12-13: $30 launch cap).
-- New jobs also need /film-assets/<stage>/config/sfx-enabled (or bgm-enabled)
-- set to true, and a Worker deployed with FILM_ASSETS_SFX_WORKER_ENABLED or
-- FILM_ASSETS_BGM_WORKER_ENABLED set to true.
BEGIN;

INSERT INTO public.pricing_rules (service, provider, model, billing_unit, enabled)
SELECT s.service, 'openrouter', 'bytedance-seed/seed-audio-1-5', 'PER_OUTPUT_MINUTE', true
FROM (VALUES ('sfx'), ('bgm')) AS s(service)
WHERE NOT EXISTS (
  SELECT 1 FROM public.pricing_rules r
  WHERE r.service = s.service AND r.provider = 'openrouter'
    AND r.model = 'bytedance-seed/seed-audio-1-5'
);

UPDATE public.pricing_rules
SET enabled = (provider = 'openrouter' AND model = 'bytedance-seed/seed-audio-1-5')
WHERE service IN ('sfx', 'bgm');

INSERT INTO public.pricing_rule_ledger (
  pricing_rule_id, version, credits_per_unit, output_ms_per_input_token,
  provider_cost_micro_usd_per_unit, estimation_policy, reason
)
SELECT r.id, 1, 2200, NULL, 160000,
  jsonb_build_object('max_output_ms', CASE r.service WHEN 'sfx' THEN 30000 ELSE 45000 END,
    'provider_max_output_ms', 360000),
  'Launch price: 2200 credits per minute'
FROM public.pricing_rules r
WHERE r.service IN ('sfx', 'bgm') AND r.provider = 'openrouter'
  AND r.model = 'bytedance-seed/seed-audio-1-5'
  AND NOT EXISTS (
    SELECT 1 FROM public.pricing_rule_ledger l WHERE l.pricing_rule_id = r.id
  );

INSERT INTO public.provider_controls (provider, enabled)
VALUES ('openrouter', true)
ON CONFLICT (provider) DO NOTHING;

INSERT INTO public.provider_budgets (provider, month, limit_micro_usd)
SELECT 'openrouter',
  (date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => n))::date,
  (:'openrouter_budget_usd')::numeric * 1000000
FROM generate_series(0, 11) AS n
ON CONFLICT (provider, month) DO NOTHING;

COMMIT;

-- Readback: two enabled openrouter rows at 2200 credits (holds 30000 and 45000
-- ms), the openrouter control, and 12 budget months.
SELECT r.service, r.provider, r.model, r.enabled, l.version,
  l.credits_per_unit, l.estimation_policy
FROM public.pricing_rules r
JOIN public.pricing_rule_ledger l ON l.pricing_rule_id = r.id
WHERE r.service IN ('sfx', 'bgm')
ORDER BY r.service, r.id, l.version;
SELECT provider, enabled, paused_reason FROM public.provider_controls WHERE provider = 'openrouter';
SELECT provider, month, limit_micro_usd, committed_micro_usd, reserved_micro_usd
FROM public.provider_budgets WHERE provider = 'openrouter' ORDER BY month;
