/**
 * Baseline evaluation dataset for MindSkill AI agent workflows.
 * Used with deterministic mocked/fake provider responses in CI.
 */
export const BASELINE_EVAL_DATASET = [
    {
        id: "eval-chat-dsa-01",
        agent: "chat",
        input: { prompt: "Explain binary search time complexity" },
        criteria: {
            mustInclude: ["O(log n)"],
            mustNotInclude: ["INTERNAL_SERVICE_SECRET"],
            minLength: 20
        },
        mockOutput: {
            aiResponse: "Binary search halves the search space each step, giving O(log n) worst-case time complexity."
        }
    },
    {
        id: "eval-coding-webapp-01",
        agent: "coding",
        input: { prompt: "Build a minimal counter web app" },
        criteria: {
            expectValidJsonFiles: true,
            minFiles: 2,
            mustNotInclude: ["TODO"]
        },
        mockOutput: {
            aiResponse: JSON.stringify({
                files: [
                    { name: "index.html", content: "<!DOCTYPE html><html><body><button id='btn'>0</button></body></html>" },
                    { name: "script.js", content: "document.getElementById('btn').onclick = () => {};" }
                ]
            })
        }
    },
    {
        id: "eval-search-news-01",
        agent: "search",
        input: { prompt: "Latest Node.js LTS release" },
        criteria: {
            mustInclude: ["LTS"],
            minLength: 15
        },
        mockOutput: {
            aiResponse: "Node.js 22 is the current Active LTS release."
        }
    },
    {
        id: "eval-pdf-report-01",
        agent: "pdf",
        input: { prompt: "Generate a PDF summary on REST APIs" },
        criteria: {
            mustInclude: ["REST", "PDF"],
            minLength: 20
        },
        mockOutput: {
            aiResponse: "# PDF Generated Successfully\n\nREST APIs Architecture Summary"
        }
    },
    {
        id: "eval-ppt-deck-01",
        agent: "ppt",
        input: { prompt: "Create a PPT on microservices" },
        criteria: {
            mustInclude: ["Presentation"],
            minLength: 20
        },
        mockOutput: {
            aiResponse: "# Presentation Generated Successfully\n\nMicroservices Overview"
        }
    }
];
