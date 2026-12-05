import { createSlice } from '@reduxjs/toolkit';

/**
 * Validates that a returned credit balance is a finite non-negative number.
 * Uses explicit type/finiteness checks so valid zero balances (0) are accepted.
 */
export const isValidCreditBalance = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * ============================================================================
 * USER REDUX SLICE
 * ============================================================================
 * Manages authenticated user state (name, email, avatar, plan, credits)
 * and initial session resolution state (authLoading).
 * ============================================================================
 */
const userSlice = createSlice({
    name: 'user',
    initialState: {
        userData: null,
        authLoading: true,
    },
    reducers: {
        setUserdata: (state, action) => {
            state.userData = action.payload;
            state.authLoading = false;
        },
        updateUserCredits: (state, action) => {
            if (state.userData && isValidCreditBalance(action.payload)) {
                state.userData = {
                    ...state.userData,
                    credits: action.payload,
                };
            }
        },
        setAuthLoading: (state, action) => {
            state.authLoading = action.payload;
        }
    }
});

export const { setUserdata, updateUserCredits, setAuthLoading } = userSlice.actions;
export default userSlice.reducer;
