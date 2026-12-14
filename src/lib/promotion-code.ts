import { z } from "zod/v4";

export const promotionCodeSchema = z.string()
  .trim()
  .toUpperCase()
  .min(3, "Le code doit contenir au moins 3 caractères.")
  .max(40, "Le code doit contenir au plus 40 caractères.")
  .regex(/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/, "Le code peut contenir des lettres, des chiffres et des tirets.");
