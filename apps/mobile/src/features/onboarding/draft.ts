import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  NO_CHOICES,
  withBrand,
  withGeneration,
  withModel,
  withVariant,
  withVariantSkipped,
  withYear,
  type Choice,
  type GenerationChoice,
  type VehicleChoices,
} from "./cascade";
import { onboardingStorage } from "./storage";

/**
 * Bumped whenever the persisted shape changes. A draft written by an older
 * shape is discarded rather than migrated — a half-restored form is worse than
 * filling it again, and a migration for a draft measured in minutes of a
 * person's time is not worth writing.
 *
 * 2 drops `step`: the six-screen wizard became one screen, so there is no
 * position to restore. A v1 draft therefore carries a field this shape has no
 * home for, which is exactly the case `migrate` discards.
 */
export const DRAFT_VERSION = 2;

interface DraftData extends VehicleChoices {
  version: number;
  /** Stamped on first write; a draft belonging to another account is discarded. */
  userId: string | null;
  displayName: string;
}

const EMPTY: DraftData = {
  version: DRAFT_VERSION,
  userId: null,
  displayName: "",
  ...NO_CHOICES,
};

export interface DraftState extends DraftData {
  setDisplayName(name: string): void;
  setBrand(choice: Choice): void;
  setModel(choice: Choice): void;
  setGeneration(choice: GenerationChoice): void;
  setYear(year: number): void;
  setVariant(choice: Choice): void;
  skipVariant(): void;
  adoptUser(userId: string): void;
  clear(): void;
}

/**
 * The persisted draft.
 *
 * Deliberately thin: every rule about which choice invalidates which other
 * choice lives in `cascade.ts`, which is pure and testable. This file is the
 * wiring — persistence, the account stamp, and nothing else. `canSave` is
 * re-exported so callers still have one import.
 */
export const useDraft = create<DraftState>()(
  persist(
    (set, get) => ({
      ...EMPTY,

      setDisplayName: (displayName) => set({ displayName }),

      setBrand: (brand) => set(withBrand(get(), brand)),
      setModel: (model) => set(withModel(get(), model)),
      setGeneration: (generation) => set(withGeneration(get(), generation)),
      setYear: (year) => set(withYear(get(), year)),
      setVariant: (variant) => set(withVariant(get(), variant)),
      skipVariant: () => set(withVariantSkipped(get())),

      adoptUser: (userId) => {
        const current = get();
        if (current.userId !== null && current.userId !== userId) {
          set({ ...EMPTY, userId });
          return;
        }
        if (current.userId === null) set({ userId });
      },

      clear: () => set({ ...EMPTY }),
    }),
    {
      name: "anakmobil.onboarding.draft",
      storage: createJSONStorage(() => onboardingStorage),
      version: DRAFT_VERSION,
      // A shape written by an older version is dropped, not migrated.
      migrate: () => ({ ...EMPTY }),
    },
  ),
);
