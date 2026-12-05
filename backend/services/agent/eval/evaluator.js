/**
 * Lightweight, repeatable AI Evaluation Framework for MindSkill AI.
 */

export const validateDataset = (dataset) => {
    if (!Array.isArray(dataset) || dataset.length === 0) {
        throw new Error("Evaluation dataset must be a non-empty array");
    }
    const ids = new Set();
    for (const item of dataset) {
        if (!item || typeof item !== "object") throw new Error("Each dataset item must be an object");
        if (!item.id || typeof item.id !== "string") throw new Error("Dataset item missing string id");
        if (ids.has(item.id)) throw new Error(`Duplicate dataset item id: ${item.id}`);
        ids.add(item.id);
        if (!item.agent || typeof item.agent !== "string") throw new Error(`Dataset item ${item.id} missing agent`);
        if (!item.input || typeof item.input.prompt !== "string") throw new Error(`Dataset item ${item.id} missing input.prompt`);
        if (!item.criteria || typeof item.criteria !== "object") throw new Error(`Dataset item ${item.id} missing criteria`);
    }
    return true;
};

export const evaluateCase = (testCase, output) => {
    const text = typeof output?.aiResponse === "string" ? output.aiResponse : "";
    const criteria = testCase.criteria || {};
    const failures = [];
    let checks = 0;
    let passedChecks = 0;

    if (typeof criteria.minLength === "number") {
        checks++;
        if (text.length >= criteria.minLength) passedChecks++;
        else failures.push(`Length ${text.length} < minLength ${criteria.minLength}`);
    }

    if (Array.isArray(criteria.mustInclude)) {
        for (const token of criteria.mustInclude) {
            checks++;
            if (text.toLowerCase().includes(token.toLowerCase())) passedChecks++;
            else failures.push(`Missing required substring: "${token}"`);
        }
    }

    if (Array.isArray(criteria.mustNotInclude)) {
        for (const forbidden of criteria.mustNotInclude) {
            checks++;
            if (!text.toLowerCase().includes(forbidden.toLowerCase())) passedChecks++;
            else failures.push(`Contains forbidden substring: "${forbidden}"`);
        }
    }

    if (criteria.expectValidJsonFiles) {
        checks++;
        try {
            const parsed = JSON.parse(text);
            const minFiles = criteria.minFiles || 1;
            if (Array.isArray(parsed?.files) && parsed.files.length >= minFiles) {
                passedChecks++;
            } else {
                failures.push(`Expected at least ${minFiles} files in JSON output`);
            }
        } catch {
            failures.push("Output is not valid JSON");
        }
    }

    const score = checks === 0 ? 1 : Number((passedChecks / checks).toFixed(4));
    return {
        id: testCase.id,
        agent: testCase.agent,
        passed: failures.length === 0,
        score,
        failures
    };
};

export const runEvaluation = async (dataset, runner = null) => {
    validateDataset(dataset);
    const results = [];
    for (const tc of dataset) {
        const start = Date.now();
        const output = runner ? await runner(tc) : tc.mockOutput;
        const evalResult = evaluateCase(tc, output);
        results.push({ ...evalResult, durationMs: Date.now() - start });
    }
    const passedCases = results.filter(r => r.passed).length;
    const totalCases = results.length;
    const averageScore = Number((results.reduce((s, r) => s + r.score, 0) / totalCases).toFixed(4));
    return {
        totalCases,
        passedCases,
        failedCases: totalCases - passedCases,
        passRate: Number((passedCases / totalCases).toFixed(4)),
        averageScore,
        results
    };
};
