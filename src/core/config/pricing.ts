// Engine config — interfaces for pricing plan and FAQ definitions

export interface PricingPlan {
  id: string;
  name: string;
  description: string;
  priceMonthly: string;
  priceQuarterly?: string;
  priceYearly: string;
  features: string[];
  cta: string;
  popular?: boolean;
  /**
   * Values for placeholders in name, description, features and cta, so
   * text built from numbers or currencies stays one translatable message:
   * name '{brand} membership ({currency})' with { brand, currency }.
   * Numbers are formatted for the page locale.
   */
  values?: Record<string, string | number>;
}

export interface PricingFaq {
  question: string;
  answer: string;
}
