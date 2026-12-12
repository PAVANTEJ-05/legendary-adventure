-- Voice Design launch price for a deployed environment (operator script).
-- Run once per environment as the migration owner, after migration 0023 and the
-- runtime grants:
--   psql "$DIRECT_OWNER_URL" -X -v ON_ERROR_STOP=1 -f backend/scripts/voice-design-pricing.sql
-- It is safe to run again: it adds the rule and its launch price only when they
-- are missing, then makes the Gemini rule the only enabled voice_design rule.
-- Same values as the voice rule in backend/scripts/seed.ts: 1200 credits per
-- created voice sample, 1-3 variants per design, 200 provider voice slots.
-- New designs also need /film-assets/<stage>/config/voice-design-enabled=true
-- and a Worker deployed with FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED=true.
-- To pause new designs, set that SSM flag to false; this rule can stay.
BEGIN;

INSERT INTO public.pricing_rules (service, provider, model, billing_unit, enabled)
SELECT 'voice_design', 'gemini', 'gemini-3.8-flash-tts', 'PER_ITEM', true
WHERE NOT EXISTS (
  SELECT 1 FROM public.pricing_rules
  WHERE service = 'voice_design' AND provider = 'gemini'
    AND model = 'gemini-3.8-flash-tts'
);

UPDATE public.pricing_rules
SET enabled = (provider = 'gemini' AND model = 'gemini-3.8-flash-tts')
WHERE service = 'voice_design';

INSERT INTO public.pricing_rule_ledger (
  pricing_rule_id, version, credits_per_unit, output_ms_per_input_token,
  provider_cost_micro_usd_per_unit, estimation_policy, reason
)
SELECT r.id, 1, 1200, NULL, 20000,
  '{"max_items": 3, "voice_provider_slots": 200}'::jsonb,
  'Launch price: 1200 credits per voice sample'
FROM public.pricing_rules r
WHERE r.service = 'voice_design' AND r.provider = 'gemini'
  AND r.model = 'gemini-3.8-flash-tts'
  AND NOT EXISTS (
    SELECT 1 FROM public.pricing_rule_ledger l WHERE l.pricing_rule_id = r.id
  );

COMMIT;

-- Readback: expect one enabled gemini row with 1200 credits and max_items 3.
SELECT r.service, r.provider, r.model, r.enabled, l.version,
  l.credits_per_unit, l.estimation_policy
FROM public.pricing_rules r
JOIN public.pricing_rule_ledger l ON l.pricing_rule_id = r.id
WHERE r.service = 'voice_design'
ORDER BY r.id, l.version;
