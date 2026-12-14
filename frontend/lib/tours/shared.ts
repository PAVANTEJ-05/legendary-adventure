// Helpers shared by the tour content files.

import type { TourStep } from "../tour";

/** Sets `route` on every step, so a tour opened in the middle still lands on the right page. */
export const on = (route: string, steps: TourStep[]): TourStep[] =>
  steps.map((step) => ({ route, ...step }));
