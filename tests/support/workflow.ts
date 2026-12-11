/** The setup-node step every workflow uses: the pinned action reading .tool-versions, no cache. */
export const SETUP_NODE_STEP =
  '- uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n' +
  '        with:\n          node-version-file: .tool-versions\n          package-manager-cache: false';

/** A top-level job's indented body and its steps, each starting at its `- ` line. */
export function jobSteps(workflow: string, job: string) {
  const body =
    workflow.match(new RegExp(`^ {2}${job}:\\n((?: {4}[^\\n]*\\n|\\n)*)`, 'm'))?.[1] ?? '';
  return { body, steps: body.split(/(?=^ {6}- )/m).slice(1) };
}
