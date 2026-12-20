// These one-shot tools also run directly under Node without the web loader.
// Check before loading any client, looking up profiles or constructing a request.
if ((process.env.ECL_FACTS_COMPATIBILITY || "legacy") !== "legacy") {
  console.error("This command is unavailable in the selected compatibility mode.");
  process.exit(1);
}
