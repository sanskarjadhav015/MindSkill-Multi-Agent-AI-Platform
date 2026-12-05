import axios from "axios";

/**
 * ============================================================================
 * AXIOS API CLIENT INSTANCE
 * ============================================================================
 * Pre-configured with base URL pointing to the API Gateway, credentials
 * enabled for HTTP-only session cookies, request timeouts, normalized error
 * messages, unauthorized session-expiration events, and safe GET-only retries.
 * ============================================================================
 */
const api = axios.create({
    baseURL: import.meta.env.VITE_SERVER_URI || "",
    withCredentials: true,
    timeout: 30_000,
});

export function getApiErrorMessage(error) {
    if (!error) return "An unexpected error occurred.";
    if (error.code === "ECONNABORTED" || error.message?.includes("timeout")) {
        return "Request timed out. Please try again.";
    }
    if (!error.response) {
        return "Network error. Please check your internet connection.";
    }
    const status = error.response.status;
    const serverMsg = error.response.data?.message || error.response.data?.error;
    if (serverMsg) return serverMsg;
    if (status === 401) return "Your session has expired. Please sign in again.";
    if (status === 403) return "You do not have permission to perform this action.";
    if (status === 429) return "Too many requests. Please wait a moment and try again.";
    if (status >= 500) return "Server error. Please try again in a moment.";
    return "Request failed. Please try again.";
}

api.interceptors.response.use(
    (response) => response,
    async (error) => {
        const config = error?.config;
        const status = error?.response?.status;

        // Notify app on 401 (except /api/me or /api/auth/login)
        if (
            status === 401 &&
            typeof window !== "undefined" &&
            config?.url &&
            !config.url.includes("/api/me") &&
            !config.url.includes("/api/auth/login")
        ) {
            window.dispatchEvent(new CustomEvent("mindskill:unauthorized"));
        }

        // Safe retry: ONLY idempotent GET requests, max 1 retry, on network error or 502/503/504
        const isIdempotentGet = config?.method?.toLowerCase() === "get";
        const isTransient = !error?.response || [502, 503, 504].includes(status);
        if (isIdempotentGet && isTransient && config && !config._retried) {
            config._retried = true;
            return api(config);
        }

        error.userMessage = getApiErrorMessage(error);
        return Promise.reject(error);
    }
);

export default api;
