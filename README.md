# Request Replay

Source snapshot for Request Replay v2.14.0, built by [dolepee](https://github.com/dolepee). The working app is shown in the [v2.14.0 walkthrough](https://youtu.be/voYGki-tGzg). This repository does not include the live Forge registration, the private installation link, or any Jira tenant data.

Request Replay helps Jira Service Management admins catch broken intake rules before rollout. Save synthetic requests across request types, replay the suite against the project's saved configuration, and see what regressed since a known good run.

## Use Request Replay

Open **Request Replay** in a Jira Service Management space where you have permission to administer the project. Add named cases and choose their request types. Enter fictional values for the request fields or attached form questions and choose whether Jira should accept or reject each case. For a rejection case, select an expected error field to require Jira to report a problem at that specific field or question. You can target fields whose values the case editor cannot supply. Choose **Any validation error** for a case that should pass for any Jira validation rejection.

With a pinned baseline for the same case version, an exact rejection case also flags any newly rejected field or form question that Jira identifies. This comparison tracks named locations. Pair it with a case Jira should accept to verify that a valid request can still pass. To keep a case focused after an intentional change, update its fictional answers to satisfy the new requirement and rerun. If Jira removes the expected error target, choose a replacement or deliberately select **Any validation error** before saving. Clearing unavailable answers preserves the error target.

A workspace supports up to 24 saved cases and 24 declared preset expectations, one preset expectation per request type. The shared workspace storage limit can be reached earlier with long cases. Run the suite and save an all-passing run as your baseline. Run it again after a saved change. A regression identifies the affected case and Jira's reported field or form question. Run the suite after the fix to confirm recovery. Validation runs as the signed-in admin against saved configuration. It does not create tickets or exercise the customer portal, notifications, or rules that start after ticket creation.

When you change a case's inputs or expected result, its pinned baseline still describes the older version. Run the revised case to establish its new result. Later runs of that version can show **Regression** or **Recovered** while the old baseline stays pinned. Rename-only edits preserve the comparison. Replace the baseline when you want a verified passing run of the revised suite to become the reference.

Use **Duplicate** on a saved case to start a new case on that request type with the same answers and expected outcome. Review the copy and save it as a separate case. In **Request type coverage**, track paths you want included even if they have no cases yet. **Untested** means the tracked path has no cases. **Needs run** means a saved or edited case lacks a result for its current version. The coverage view shows inconclusive cases and editor limits it has observed for required fields. Intentional rejection cases without an acceptance case are labeled separately.

Older baselines can lack the error locations needed to compare exact rejection cases. Review the current results and replace the baseline with a verified passing run to capture those locations.

Finish saving Jira configuration before starting a run. Request Replay compares the attached form and request field configurations returned by Jira before and after replay. A detected change or a failed configuration check marks the affected cases inconclusive.

### Verify a hidden preset

In **Check a shared work type**, select the request type that owns the preset. Choose **Set a hidden preset expectation**, select a hidden single-choice field and the option it should use, then save. Each request type can have its own expectation, up to 24 per suite. Select another request type to protect its preset as well. The coverage table shows which routes have an expectation. Run the saved suite to compare the expected option with the value Jira reports. A different valid preset can leave the request cases passing and still show **Hold rollout** with the field, both values, and a link to that request form. An unavailable or changing value shows **Unverified**. Save the fix in Jira and rerun the suite to verify it against the same expectation.

This check inspects the request type’s saved preset as the signed-in admin. Actual routing rules and other actions that start after request creation require a separate check.

If two request types on the same work type reject the same Jira field, open the **space settings summary** from the result. In a company-managed space, the **Fields** section links to its assigned scheme. Check the field’s requirement for that work type before editing a shared rule. In a team-managed space, check the field under **Space settings → Work types**.

For a regression at a Jira select field, Replay can show the change in visibility, requirement, or preset that Jira reported. The timestamps are when Replay observed each state. If Jira omits a hidden field or its preset, the result marks that information as unavailable. To capture settings for a baseline from an older version, pin a verified passing run again.

For conditional forms, use Jira's form preview to check which questions appear for the answers in your case. Leave hidden answers blank to reproduce that portal path. You can also supply a hidden answer deliberately to test how Jira validates that payload. If a saved answer's format changes, such as when a short-text question becomes a Paragraph, review the case and save it again before replaying it.

Use a test project and fictional values. Project admins can see the saved cases, the detailed latest run, the pinned baseline, and summaries of up to eight previous runs. The app stores them within Forge for that Jira site and project.

## Use the release evidence

The decision summarizes only recorded checks. **Hold** means a demonstrated mismatch or unexpected validation result; **Checks incomplete** means there is not enough confirmed evidence, for example because a route is uncovered, Jira did not report a preset or work type mapping, or a setting changed mid-run. Incomplete is not a pass. A passing route has no observed discrepancy in the saved checks that actually ran; it is not proof of correct customer access, queues, SLAs, or settings changed after the displayed timestamp. Follow the repair link, save changes in Jira, then rerun the unchanged suite. Use **Show evidence to copy** for a redacted record tied to its run and baseline; only include Jira field labels and settings links when sharing with authorized internal reviewers. Internal repair links use the Jira site address verified for that session; when unavailable, open the repair links inside Jira instead. Neither version exposes test answers or raw Jira errors.

## Install and save your first baseline

**Request Replay needs Jira Service Management (JSM) on the Jira Cloud site.** It does not run in Jira Software or Jira business spaces.

**Evaluating a build someone shared?** Use the installer supplied through your authorized review channel. This source snapshot is not an installer. Use an existing JSM site and service space you are authorized to test. If you only have ordinary Jira, or lack the access or permissions for the step you are trying, stop and report the missing prerequisite. Do not create a site, enable JSM, add or buy a seat, or change Jira settings just to try the app.

**Setting it up for your team?** Ask your site admin which JSM site to use. If your organization decides to enable JSM or [create a service space](https://support.atlassian.com/jira-service-management-cloud/docs/create-a-service-project/), handle that separately through your usual admin process. Check your [JSM plan's agent allowance](https://www.atlassian.com/software/jira/service-management/pricing) before adding seats. The Free plan allows up to three agents.

- **Install:** An Atlassian site admin installs via the full sharing link supplied by the app owner. See [Forge app installation](https://developer.atlassian.com/platform/forge/distribute-your-apps/).
- **Run:** Use an account that can open the JSM service space, has **Administer Projects** permission there, and can create requests on the request type you are testing. Jira requires that permission to validate, but Replay does not create a request. The same account can install and run if it has the relevant permissions. Portal-only customer access is not sufficient.

1. For a fresh-install check, open **Atlassian Administration → Apps → Sites → your site → Connected apps** before opening the Forge Sharing link. Confirm Request Replay is absent from that authorized JSM site. Leave any existing copy in place; use a site without one for a fresh install, or skip to step 2 if you only need to try the installed build. Open the full Forge Sharing link supplied by the app owner, keeping its signed parameters. Select **Get app**, choose that site, review the permissions, and install. Whatever the installer shows, return to **Connected apps** for the same site and verify Request Replay is listed before continuing. **Already installed** or a return to the landing page alone does not confirm a fresh install.
2. Open a JSM service space you administer. In its sidebar, select **Request Replay**. Expand **Apps** if the sidebar groups it there, and scroll down if needed. If you don't see the app, confirm you are in a service space on the site where it was installed and have **Administer Projects** permission. Request Replay is not listed in ordinary Jira spaces.

For a fresh workspace, **Read request types and hidden presets** is a read-only look at settings Jira exposes. A reported hidden default is not automatically the expected value. Select only the observed values you intend to preserve, then confirm them together. Replay rechecks the values before saving and does not change Jira settings. A hidden field or preset Jira did not report remains unverified. To declare a different intended option, edit the expectation under **Check a shared work type**.

If the request type accepts ordinary Summary and Description text, use **Save synthetic first case** and then **Run suite**. Replay does not guess required business inputs. The onboarding example below is a separately named fixture and should only be configured in a disposable service space.

3. Choose **Create first case**, select a request type you already use, and enter fictional answers. **Fill sample text** can fill empty Summary and Description fields when Jira exposes them. Complete any other answers Jira needs. If the editor flags a required field it cannot fill, try another request type for the first case. Keep **Accepted by Jira** as the expected outcome and choose **Save case**.
4. Choose **Run suite**. For any unexpected result, read **Jira validation**, then edit the case or choose another request type and rerun. When the suite behaves as expected, choose **Save as baseline**. Reload to confirm the **Baseline** timestamp is still visible.

Atlassian's consent screen shows `write:servicedesk-request`. Its validation API requires that scope, and Request Replay uses it to validate synthetic requests without creating tickets. The other scopes let the app load field and form definitions, verify project-admin access, and save the workspace in Forge.

The optional starter suite works with two request types named **Request a laptop** and **Request access**. Attach a form with a short-text question named **Asset tag** to the laptop type, enable validation, and set its pattern to `^(OLD|NEW)-[0-9]{3}$`. Request Replay checks the starter cases against Jira before saving them and reports fields or rules that block setup. You can also create cases for your existing request types.

## Reproduce hidden preset drift or a validation regression

Use an empty, disposable **company-managed** Jira Service Management space. You'll need a Jira admin to configure the field and a space admin to edit request forms and run Replay. One account can have both roles. Choose **General service management** and set **Channel access** to **Restricted** when you create the space. [Create a service space](https://support.atlassian.com/jira-service-management-cloud/docs/create-a-service-project/)

If the sidebar's **Create space** picker stays blank on a new site, open the **Spaces** directory and select **Work requests** from the **Templates** panel. It opens the **General service management** template. Choose **Select a company-managed space**.

### Set up the request types and field

1. Go to **Space settings → Request management → Request types**. Use **Actions → Duplicate** on **Ask a question** twice. Name the copies **Employee onboarding** and **Contractor onboarding**, then choose **Next → General → Create** for each. Both should use the same underlying work type. Use **Submit a request or incident** as the unrelated control and confirm it uses a different work type. Template names can vary. If needed, duplicate a request type with Summary and Description for the two onboarding types and use a simple request type on a different work type for the control. [Duplicate a request type](https://support.atlassian.com/jira-service-management-cloud/docs/duplicate-a-request-type/)
2. As a Jira admin, go to **Settings → Work items → Fields → Create new field**. Create a native **Single select** field (also labeled **Select List (single choice)**) called **Onboarding routing preset** with options **Employee intake** and **Contractor intake**. Leave the field's global default empty. [Create a Jira field](https://support.atlassian.com/jira-cloud-administration/docs/create-a-new-field/)
3. Under **Settings → Work items → Field schemes**, find the scheme associated only with your test space. If the scheme is shared, copy it and associate only the test space with the copy. Select **Add fields**, check **Onboarding routing preset**, then select **Add 1 field**. On its row select **Actions → Change field behavior by work type**. In **Available on**, clear **All work types** and choose only **Ask a question**. In **Required on**, choose **Required on selected work types** and select that same work type. Choose **Save** and check that the row shows only one work type in both columns. If your site uses legacy **Field configurations**, map a dedicated field configuration to the shared onboarding work type in the test space. [Set field behavior by work type](https://support.atlassian.com/jira-cloud-administration/docs/change-the-way-fields-behave-for-different-work-types/) · [Manage scheme associations](https://support.atlassian.com/jira-cloud-administration/docs/associate-a-space-with-a-field-scheme/) · [Map legacy configurations](https://support.atlassian.com/jira-cloud-administration/docs/associate-field-behavior-with-an-issue-type/)
4. Before editing either request form, open **Space settings → Request management → Screens**. Edit the screen scheme for the shared onboarding work type, then open its **Create Issue** screen (or **Default** if no separate create screen is assigned). Use a screen configuration dedicated to the disposable space. Add **Onboarding routing preset** to that screen so it appears in the request form's field picker. [Add a field to the create screen](https://support.atlassian.com/jira/kb/unable-to-add-find-a-field-in-request-form-under-request-types-setting/)
5. Back in **Space settings → Request management → Request types**, open **Employee onboarding → Request form**. Find **Onboarding routing preset** in the form. If Jira hasn't placed it there, add it from the fields panel. Expand the routing field, select **Use preset value and hide from portal**, and choose **Set as default** next to **Employee intake**. Confirm that button now says **Clear default** before choosing **Save changes**. Repeat for **Contractor onboarding** with **Contractor intake**. Reopen both forms and verify the **Hidden** label and selected default on the routing field. If the field is missing from the picker, check its scheme, context and work type's create screen. [Customize a request type](https://support.atlassian.com/jira-service-management-cloud/docs/customize-the-fields-of-a-request-type/) · [Troubleshoot a missing field](https://support.atlassian.com/jira/kb/unable-to-add-find-a-field-in-request-form-under-request-types-setting/)

### Save the three validation cases

1. Open **Filters → Search work items**, switch to **JQL**, and run `project = RRPTEST`, replacing `RRPTEST` with your space key. Start with zero results. [Find work items with JQL](https://support.atlassian.com/jira-software-cloud/docs/what-is-advanced-search-in-jira-cloud/)
2. Open **Apps → Request Replay** in the test space. Select **Create first case**, then **New case** for the other two. Save the three cases below with **Accepted by Jira** as their expected outcome. Leave **Onboarding routing preset** unset in all cases so Jira supplies the hidden preset. Use fictional values for any other required inputs your template exposes.

   | Case | Request type | Summary | Description |
   | --- | --- | --- | --- |
   | Employee onboarding baseline | Employee onboarding | Synthetic employee onboarding | Set up access for a fictional employee. |
   | Contractor onboarding baseline | Contractor onboarding | Synthetic contractor onboarding | Set up access for a fictional contractor. |
   | Unrelated intake control | Submit a request or incident | Synthetic unrelated request | Check an unrelated intake path. |

   Jira may label the onboarding Summary **What is your question or general request?** and the unrelated Description **What are the details of your request?**.

3. Select **Run suite** and confirm **3 of 3** behaved as expected. If a case does not match, resolve it before continuing. Do not pin yet. Follow either recipe below with the same saved cases.

### Recipe A: Hold on a wrong hidden preset while all cases still pass

1. In Request Replay, select **Check a shared work type** and declare **Contractor intake** as the expected hidden preset for **Contractor onboarding**. Run the same three saved cases. Confirm **3 of 3** match and the declared preset matches, then choose **Save as baseline** (or **Replace baseline** if this disposable suite already has one). Reload, record its timestamp, and keep that baseline untouched for the rest of this check.
2. In the disposable Jira space, open the **Contractor onboarding** request form and expand **Onboarding routing preset**. Keep **Use preset value and hide from portal** enabled. Change only the default to **Employee intake**, save, then reopen the form to verify the field is still hidden and that **Employee intake** shows **Clear default**.
3. Run the same suite. The saved cases should still show **3 of 3** as expected while the release recommendation shows **Hold rollout**. Confirm the report names the declared **Contractor intake** and the observed **Employee intake**. If Jira does not supply the needed evidence, read the reported reason and rerun; **Checks incomplete** is not the same as a confirmed mismatch.
4. Restore the hidden default to **Contractor intake** in Jira. Reopen the request form to confirm the saved setting, then run the same suite again. Confirm the preset matches, the route's Hold has cleared, the baseline timestamp is unchanged, and the JQL search still finds zero work items. Restore the setting before leaving if you stop early. Other uncovered routes can keep the overall decision Incomplete.

### Recipe B: Cause an actual validation regression

This separate check makes a required field visible, rather than choosing a different hidden default. Start with the original or restored Jira settings.

1. Run the saved suite, confirm **3 of 3** match and any saved preset expectations are verified. If you just completed Recipe A, keep its expectation and baseline. Otherwise, choose **Save as baseline** (or **Replace baseline** if the disposable suite already has one). Record the baseline timestamp.
2. In Jira settings, open only **Contractor onboarding → Request form**. Expand **Onboarding routing preset**, clear **Use preset value and hide from portal**, keep the field required, and select **Save changes**. Wait for the save to finish, then reopen the settings page. Check that the **Onboarding routing preset** row shows **Required** and that its hide checkbox is clear. If Jira still shows the field as **Hidden**, repeat the change and verify the saved setting before running Replay again.
3. Select **Run suite** and confirm **2 of 3** behaved as expected. The contractor row should show **Regression** and name **Onboarding routing preset** in **Jira validation**. Employee and unrelated cases should both show **As expected**. Replay may say **Field not reported by Jira** for the old state when Jira omits the hidden field. If you kept the hidden preset expectation and Jira reports the same field as visible in both reads on its confirmed mapping, the preset also mismatches. If visibility cannot be confirmed, the preset alone is unverified.
4. Open the contractor request form again using its named request-form link in the regression detail. On **Onboarding routing preset**, restore **Use preset value and hide from portal** and choose **Set as default** next to **Contractor intake**. If Jira collapses the field editor, reopen it and confirm that **Contractor intake** shows **Clear default**. You can use Tab and Enter to select the option if the row keeps collapsing. Choose **Save changes**. Reopen the form to verify the **Hidden** label and the selected default. If either reverted, repeat the save from the reopened form. Restore the setting before leaving if you stop the test early.
5. Run the unchanged suite again. Confirm **3 of 3** and **Recovered** on the contractor row. Reload Replay and confirm the same recovered row and original **Baseline** timestamp. Run the same JQL search again and confirm zero results.

This checks Jira's saved request validation as the signed-in admin. Keep it ticket-free by running the saved cases in Replay throughout. Customer access, portal submission, and actions after creation need separate checks.

## Develop locally

Use Node.js 24.22.1 or a later 24.x release. Install the locked dependencies with `npm ci`, then run `npm test`. The tests use synthetic cases and mocked Jira responses. They do not require access to a Jira account.

### Forge registration for authorized deployments

The app ID in `manifest.yml` is a placeholder, not a live registration. If you are authorized to deploy a copy, use your own Forge developer account and follow Atlassian's [Forge registration instructions](https://developer.atlassian.com/platform/forge/cli-reference/register/) to register a new app ID. Do not reuse the official app ID or an installer intended for someone else. After registration, run `forge lint`, then follow the [Forge deployment and installation guide](https://developer.atlassian.com/platform/forge/getting-started/). Install only on a Jira Service Management development site you are authorized to use.

The app reads request and form definitions and checks project permissions. The Jira validation endpoint requires the `write:servicedesk-request` scope even though Request Replay only calls the endpoint that validates without persisting a request. `storage:app` enables Forge storage.


## Source visibility and dependencies

This source is available for review. No open-source license is granted for Request Replay by this snapshot. Third-party dependencies remain subject to their own licenses; this repository does not bundle their installed code.
