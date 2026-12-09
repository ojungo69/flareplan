# Cloudflare Workers design review checklist

Use it for every design review and decision. Write down what you checked, what you found, and what you could not
check.

1. **Requirement.** Restate the business requirement in the team's words. Note any number it depends on (latency,
   how fresh data must be, volume, cost ceiling) and whether the request gives it.
2. **Options.** List the options you considered, always including keeping the current design. Say what each one
   needs to change.
3. **Consistency and concurrency.** For every write path, say which product holds the state and what it guarantees:
   eventual consistency, transactions, a single-threaded owner, or none. Check that the requirement's guarantee
   (for example one winner, no lost update, read-your-writes) is one the product gives.
4. **Delivery and retries.** For queues, workflows, cron and retries, say how often a message or step can run
   (at least once, at most once) and whether the code is safe when it runs twice.
5. **Configuration.** Check every binding the code uses against the Wrangler config for each environment that is
   deployed. Bindings and vars are not always inherited by named environments.
6. **Secrets.** Secrets are set as secrets, not as plain vars or in the repository.
7. **Account.** The resources the config names exist in the right account. A listing that failed or stopped
   part-way proves nothing about what is missing.
8. **Limits and cost.** Check request, CPU, storage and rate limits and the pricing model against the expected
   volume. Remember that some free allowances are shared by the whole account.
9. **Sources.** Cite the official documentation for each product behaviour you rely on. Say when a page could not
   be checked.
10. **Record.** Write the decision with the template: context, drivers, options, outcome, consequences, what would
    make you revisit it, and what is still unverified.
