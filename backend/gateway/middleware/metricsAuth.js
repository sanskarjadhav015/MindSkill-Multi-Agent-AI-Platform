/**
 * Restricts operational AI metrics endpoints on the Gateway to explicitly
 * authorized administrative/operational users. Since the User schema has no
 * built-in admin role field yet, this fails closed (403) unless `req.user`
 * explicitly carries `role === "admin"` / `isAdmin === true` or matches an
 * operator-configured allowlist (`AI_METRICS_ADMIN_USER_IDS` / `AI_METRICS_ADMIN_EMAILS`).
 */
const parseCsvSet = (val) =>
    new Set(
        String(val || "")
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean)
    );

export const isAuthorizedMetricsAdmin = (user) => {
    if (!user || typeof user !== "object") return false;
    if (user.role === "admin" || user.isAdmin === true) return true;

    const allowedIds = parseCsvSet(process.env.AI_METRICS_ADMIN_USER_IDS);
    if (user.userId && allowedIds.has(String(user.userId))) return true;

    const allowedEmails = parseCsvSet(process.env.AI_METRICS_ADMIN_EMAILS);
    if (user.email && allowedEmails.has(String(user.email).toLowerCase())) return true;

    return false;
};

export const requireMetricsAccess = (req, res, next) => {
    if (!req.user || !req.user.userId) {
        return res.status(401).json({ message: "Unauthorized" });
    }
    if (!isAuthorizedMetricsAdmin(req.user)) {
        return res.status(403).json({
            message: "Forbidden: Administrative or operational privileges required"
        });
    }
    return next();
};

export default requireMetricsAccess;
