// Shared disclosure-diligence question sets. Keep this list in sync with the
// frontend copy in src/features/brand-kit/governance/DisclosureDiligenceCard.tsx
// (the React card duplicates the labels for now to avoid cross-package imports).

export type DisclosureCategory = "creation" | "transparency" | "deployment";

export const DISCLOSURE_CATEGORY_META: Record<
  DisclosureCategory,
  { label: string; description: string }
> = {
  creation: {
    label: "Creation",
    description: "Being thoughtful about which AI systems you use and how you engage with them",
  },
  transparency: {
    label: "Transparency",
    description: "Being honest about AI's role in your work with everyone who needs to know",
  },
  deployment: {
    label: "Deployment",
    description: "Taking responsibility for verifying and vouching for the outputs you use or share",
  },
};

export const DISCLOSURE_CATEGORY_QUESTIONS: Record<DisclosureCategory, string[]> = {
  creation: [
    "Which AI systems did you choose to work with and why?",
    "What data or information did you share with the AI?",
    "Were there any privacy, security, or ethical considerations in your choices?",
  ],
  transparency: [
    "Who is the audience for your project output?",
    "What expectations might they have regarding AI disclosure?",
    "How specifically did AI contribute to different aspects of your work?",
  ],
  deployment: [
    "What steps did you take to verify the accuracy and appropriateness of AI contributions?",
    "How did you ensure the final output meets your standards and requirements?",
    "What responsibility are you taking for the final product?",
  ],
};

export const DISCLOSURE_ALL_CATEGORIES: DisclosureCategory[] = [
  "creation",
  "transparency",
  "deployment",
];
