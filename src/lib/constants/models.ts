export const USER_PLANS = [
    "free",
    "go",
    "plus",
    "pro",
    "team",
    "enterprise",
] as const;

export type UserPlan = (typeof USER_PLANS)[number];

export const PLAN_RANK: Record<UserPlan, number> = {
    free: 0,
    go: 1,
    plus: 2,
    pro: 3,
    team: 4,
    enterprise: 5,
};

export const normalizePlanLabel = (
    value: string | null | undefined,
): UserPlan | null => {
    const normalized = String(value || "").trim().toLowerCase();

    if (normalized === "business") return "team";
    if (normalized === "team") return "team";
    if (normalized === "pro") return "pro";
    if (normalized === "plus") return "plus";
    if (normalized === "free") return "free";
    if (normalized === "go") return "go";
    if (normalized === "enterprise") return "enterprise";

    return null;
};

export const planRankFor = (
    value: string | UserPlan | null | undefined,
): number => {
    const normalized = normalizePlanLabel(value);

    if (!normalized) return 0;

    return PLAN_RANK[normalized] ?? 0;
};

export const isPlanAtLeast = (
    plan: UserPlan,
    required: string | UserPlan | null | undefined,
): boolean => {
    if (!required) return true;

    return planRankFor(plan) >= planRankFor(required);
};

