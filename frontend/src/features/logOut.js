import api from '../../utils/axios';
import { signOut } from "firebase/auth";
import { auth } from "../../utils/firebase";

/**
 * Logs out the active user session on the Auth Service, clears cookies,
 * and signs out of the client Firebase Auth instance.
 */
async function logOut() {
    try {
        await signOut(auth).catch((err) => {
            console.warn("Firebase client signOut warning:", err);
        });
        const { data } = await api.post("/api/auth/logout");
        return data;
    } catch (error) {
        console.error("logOut error:", error);
        return null;
    }
}

export default logOut;
