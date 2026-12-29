# Consumer GitHub App and Secret Setup

Use this guide before adding a Dependency Update Advisor caller to a consumer
repository. It records the repeatable operator setup. The consumer's adoption
record retains its own App identity, exact revisions, and trial evidence; never
put secret values, private-key material, or private consumer details here.

The caller runs from a trusted `workflow_run`, not directly from Dependabot's
pull request event. Store these values as repository **Actions** secrets. Do
not add them to the Dependabot secret store unless a separate workflow requires
them. The no-write rehearsal remains the proof that the secrets resolve in the
actual `workflow_run` context.

## Before creating credentials

1. Confirm the consumer's approved adoption record names its intended CI
   workflow and whether it already has a reviewer or a required status check.
   Keep an existing reviewer active through adoption.
2. Confirm that `dependabot-review` is advisory; do not make it a required
   check.
3. Decide which account will own the GitHub App. Use an account controlled by
   the consumer's maintainers, not a personal account that might later lose
   access.
4. Decide whether to create an App or reuse one that the same maintainers
   already use for another consumer. A shared App is one identity: anyone who
   obtains any of its private keys can write to every repository it is installed
   on. Use a separate App when that is not acceptable. To reuse one, check
   that it has exactly the permissions in step 3 of the next section, then do
   only steps 4 and 5: copy its Client ID and generate this repository's own
   key.

## Create the GitHub App

1. Open GitHub **Settings**, then **Developer settings**, then **GitHub Apps**,
   and select **New GitHub App**.
2. Give the App a name that identifies its consumer, or its purpose if several
   consumers will share it, and a homepage that identifies its owner. Disable
   webhooks: this integration needs no webhook delivery.
3. Under **Repository permissions**, grant exactly:

   - **Issues: Read and write** — covers the issue-comment endpoints that the
     App-owned review comment uses.
   - **Pull requests: Read and write** — lets the App create and update that
     comment on a pull request. GitHub refuses it with Issues alone.
   - **Commit statuses: Read and write** — publishes the advisory status on
     the verified current head.

   GitHub supplies metadata read access implicitly. Do not add Administration,
   Actions, Checks, Contents, or any organization/account permission for this
   reviewer.

4. Create the App, unless you are reusing one. From its **General** settings,
   copy its **Client ID**; this is the value for `review_app_client_id`. It is
   not the numeric App ID.
5. Open **Credentials** then **Key pairs**, choose **New key**, and keep the
   downloaded PEM private. Its complete contents, including the begin/end
   lines, are the value for `review_app_private_key`. Do not commit it, paste it
   into an issue, or send it in chat.

GitHub's current App-registration guidance is [Choosing permissions for a
GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)
and [Managing private keys for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps).

## Install on selected repositories only

1. On the App's settings page, select **Install App** and choose the consumer's
   account or organization.
2. Select **Only select repositories**, then select only the repositories whose
   approved adoption records name this App. Do not choose all repositories.
   For a shared App, add the new consumer to the existing installation.
3. Review the requested permissions one final time: only Issues, Pull
   requests and Commit statuses may be write-capable. Complete installation.
4. Record the App name/slug, installation account, selected repositories, and
   granted permissions in the consumer's private adoption record. Do not record
   its private key there.

If the App is already installed without Pull requests, add that permission in
the App's settings, then approve the updated permissions on the installation.
Do this before re-pinning the caller to a revision that requests it: until the
installation has the permission, the token step fails and no review runs.

If consumers share the App, generate a separate private key for each repository.
A separate key lets you revoke one repository's copy without interrupting the
others. It does not limit what that key can reach. If a key might have leaked,
revoke it and check every repository the App is installed on.

GitHub documents the selected-repository install flow in [Installing your own
GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app).

## Add repository Actions secrets

1. Open the consumer repository's **Settings** → **Secrets and variables** →
   **Actions** → **Secrets** → **New repository secret**.
2. Add these three names exactly:

   | Name                     | Value                                                |
   | ------------------------ | ---------------------------------------------------- |
   | `llm_api_key`            | The consumer's Mistral API key.                      |
   | `review_app_client_id`   | The GitHub App Client ID from the App settings page. |
   | `review_app_private_key` | The complete PEM private key generated above.        |

3. Do not add `GITHUB_TOKEN`: GitHub creates it for each workflow run. Do not
   use repository variables, `secrets: inherit`, a shared unscoped organization
   secret, or the Dependabot secret store for these caller inputs.
4. Verify only secret **names**, never values. For a repository the maintainer
   can run:

   ```sh
   gh secret list --repo OWNER/REPOSITORY
   ```

   The output must include all three required names. Other unrelated repository
   secrets do not become inputs to this integration.

GitHub's [repository-secret instructions](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)
cover the UI and CLI flows. The reusable workflow maps the three values by name;
GitHub does not automatically pass secrets to a reusable workflow, so the
caller must map each named secret explicitly.

## Handoff and verification

1. Tell the adoption implementer the App's public name or slug and that the
   three Actions secret names are present. Never provide secret values.
2. The implementer adds the caller and its contract test, pinned to the
   rehearsal revision, `a258af8deb6d8cb6495f4d9023e3510d5aef98f8`. It is the
   last revision that posts nothing. Later ones post to the PR, and
   [no input or flag turns that off](specs/SPEC-review-publication.md). Before
   merge, verify the App installation scope and permissions using the App
   settings page or a permitted API read.
3. After the caller is merged, run the no-write rehearsal on a current-head
   Dependabot PR. It is the required proof that the trusted `workflow_run`
   receives the named secrets, resolves the pinned workflow, and writes neither
   a status nor a comment. The job always fails, by design. Look for
   `no-write rehearsal recorded` and `nothing was published` in its log. The
   rehearsal doesn't show how a later revision reviews a PR.
4. A later production-publication gate is still required before any live
   status/comment trial. Do not infer it from credential setup or a no-write
   rehearsal. Once it passes, re-pin the caller to a live revision for the
   trial.

## If a live review fails on a rejected model reply

The reviewer checks every model reply. It retries a reply rejected for its
content (`json`, `schema`, `reference` or `policy`) once, if its call limit and
deadline allow; it doesn't retry one rejected as `envelope`. If the batch is
still rejected, the review can't finish and `dependabot-review` shows `failure`.
In the review job's log, the line starting `dependabot-review: published` counts
the replies that weren't accepted, by category, including any a retry then
recovered. Rerun the PR's CI to start a new review, which makes new model calls.

## Related contracts

See [Repository adoption](specs/SPEC-repo-adoption.md) for the complete caller,
current-head, rollback, and live-trial contract.

See the [budget guide](budget-guide.md) for the review budget settings and the
job timeout input an adopter can change.
