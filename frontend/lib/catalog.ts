// Services, models, prices and limits from GET /v1/catalog. The frontend does no price maths itself:
// it shows the catalog's unit prices and asks the server for estimates.

import { api } from "./api";
import { emit } from "./bus";
import { hostedDialogue, SUPPORTS } from "./config";
import { currentOrgId } from "./org";

let catalog: { services: any[] } = { services: [] };

/** GET /v1/orgs/:orgId/catalog (API contract); /v1/catalog before an organization is chosen. */
export const catalogPath = (org: string | null) =>
  org ? `/v1/orgs/${org}/catalog` : "/v1/catalog";

export async function loadCatalog() {
  // No catalog endpoint yet: no models, so Speak shows its model picker and Generate faded.
  catalog =
    SUPPORTS.catalog || hostedDialogue()
      ? await api(catalogPath(currentOrgId()))
      : { services: [] };
  emit("catalog", catalog);
  return catalog;
}

export const getService = (name: string) =>
  catalog.services.find((s) => s.service === name) || null;

/** A service is usable when the catalog enables it and it has at least one model. */
export const serviceEnabled = (
  cat: { services?: any[] } | null | undefined,
  name: string,
) => {
  const s = (cat?.services || []).find((x) => x?.service === name);
  return Boolean(s?.enabled && s.models?.length);
};

export const isEnabled = (name: string) => serviceEnabled(catalog, name);

export const getModels = (name: string): any[] =>
  getService(name)?.models || [];
export const getModel = (name: string, id: string | null | undefined) =>
  getModels(name).find((m) => m.id === id) || null;

const UNIT_SHORT: Record<string, string> = {
  minute: "min",
  second: "s",
  voice: "voice",
  character: "char",
};
export const priceLabel = (m: any) =>
  `${Number(m.credits_per_unit).toLocaleString()} credits / ${UNIT_SHORT[m.billing_unit] || m.billing_unit}`;
