import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "Runtime Error Reference",
  description:
    "Every Denext client reconciler runtime error code (DENEXT_* and compact production codes 1–10) with causes, fixes, and examples.",
};

interface ErrorDocSection {
  code: number;
  name: string;
  title: string;
  cause: string;
  fix: string;
  bad: string;
  good: string;
}

const ERRORS: readonly ErrorDocSection[] = [
  {
    code: 1,
    name: "DENEXT_MORE_HOOKS",
    title: "Rendered more hooks than during the previous render",
    cause:
      "A component called hooks conditionally, inside a loop, or after an early return, so the hook count changed between renders.",
    fix:
      "Call every hook unconditionally at the top of the component function before any conditional branches or early returns.",
    bad: `export function Profile({ signedIn }: { signedIn: boolean }) {
  if (!signedIn) return <p>Please sign in</p>;
  const [name, setName] = useState(""); // conditional hook!
  return <input value={name} onChange={(e) => setName(e.target.value)} />;
}`,
    good: `export function Profile({ signedIn }: { signedIn: boolean }) {
  const [name, setName] = useState("");
  if (!signedIn) return <p>Please sign in</p>;
  return <input value={name} onChange={(e) => setName(e.target.value)} />;
}`,
  },
  {
    code: 2,
    name: "DENEXT_UPDATE_DEPTH",
    title: "Maximum update depth exceeded",
    cause:
      "A component repeatedly schedules state updates during render or in an unguarded useLayoutEffect/useEffect without converging.",
    fix:
      "Move state updates into event handlers or a useEffect with an explicit dependency array and stopping condition.",
    bad: `export function Counter() {
  const [count, setCount] = useState(0);
  setCount(count + 1); // schedules an update on every render!
  return <p>{count}</p>;
}`,
    good: `export function Counter() {
  const [count, setCount] = useState(0);
  return <button type="button" onClick={() => setCount((n) => n + 1)}>{count}</button>;
}`,
  },
  {
    code: 3,
    name: "DENEXT_ASYNC_COMPONENT",
    title: "Async components are server-only",
    cause:
      "A component marked async returned a Promise while rendering in the browser. Async components are only supported as Server Components.",
    fix:
      "Fetch data in a Server Component and pass serializable props into the client component, or fetch on the client with useApi / useEffect.",
    bad: `"use client";
export async function UserCard({ id }: { id: string }) {
  const user = await fetch(\`/api/users/\${id}\`).then((r) => r.json());
  return <p>{user.name}</p>;
}`,
    good: `"use client";
import { useApi } from "denext";

export function UserCard({ id }: { id: string }) {
  const { data, pending } = useApi("/api/users/[id]", "GET", { params: { id } });
  return <p>{pending ? "Loading..." : data?.name}</p>;
}`,
  },
  {
    code: 5,
    name: "DENEXT_CLASS_DISABLED",
    title: "Class components are disabled",
    cause:
      "A React class component was rendered in a build where class component support is turned off or failed to load.",
    fix:
      "Rewrite the component as a function component using hooks, or enable compatibilityMode / classComponents in denext.config.ts.",
    bad: `export class LegacyCounter extends Component {
  render() {
    return <p>Legacy</p>;
  }
}`,
    good: `export function Counter() {
  return <p>Modern function component</p>;
}`,
  },
  {
    code: 6,
    name: "DENEXT_FORM_ACTIONS_OFF",
    title: "Form action runtime was tree-shaken out",
    cause:
      "A function-valued action or formAction prop was rendered in production, but the build scan found no reference to action or formAction in your app's own source files.",
    fix:
      "Reference action or formAction in your app's own source code (third-party library code is not scanned) and rebuild.",
    bad:
      `// Third-party library passes a function-valued formAction without app source mentioning it
<ThirdPartyForm />`,
    good: `// App source explicitly uses a form action so the build includes the form-action runtime
<form action={saveAction}>
  <button type="submit">Save</button>
</form>`,
  },
  {
    code: 7,
    name: "DENEXT_HOOK_BOUNDARIES_OFF",
    title: "Hook error-boundary runtime was tree-shaken out",
    cause:
      "A component called Preact's useErrorBoundary in production, but no app source file named useErrorBoundary or imported preact-iso.",
    fix:
      "Reference useErrorBoundary directly in your app's own source or use Denext's error.tsx / <ErrorBoundary> boundary, then rebuild.",
    bad: `// Only an external Preact library invokes useErrorBoundary
<ExternalPreactWidget />`,
    good: `import { useErrorBoundary } from "denext/preact/hooks";

export function Guard({ children }: { children: unknown }) {
  const [error] = useErrorBoundary();
  return error ? <p>Something went wrong</p> : <>{children}</>;
}`,
  },
  {
    code: 8,
    name: "DENEXT_HREF_PARAMS_OFF",
    title: "Route-pattern href filling was tree-shaken out",
    cause:
      "A route-pattern href ({ pathname: '/blog/[slug]', params }) was rendered in production, but the build scan saw none in your app's own sources.",
    fix:
      "Pass a concrete string pathname or write a route-pattern href with params in your app's own source and rebuild.",
    bad: `// Only a library passes a route-pattern href object
<LibraryLink href={{ pathname: "/blog/[slug]", params: { slug } }} />`,
    good: `import { Link } from "denext";

<Link href={\`/blog/\${encodeURIComponent(slug)}\`}>Read post</Link>`,
  },
  {
    code: 9,
    name: "DENEXT_IMAGE_BLUR_OFF",
    title: "Image blur-placeholder clearing was tree-shaken out",
    cause:
      'A server-rendered blur placeholder (placeholder="blur") appeared in production, but no app source file contained placeholder="blur".',
    fix:
      'Use placeholder="blur" in your app\'s own source and rebuild, or remove the blur placeholder attribute.',
    bad: `// Only a library emits a blur placeholder image
<LibraryHeroImage />`,
    good: `import { Image } from "denext";

<Image src="/hero.jpg" width={800} height={450} alt="Hero" placeholder="blur" />`,
  },
  {
    code: 10,
    name: "DENEXT_INVALID_CHILD",
    title: "Objects are not valid as a child",
    cause:
      "A plain JavaScript object (such as fetched data, a record, or an unbranded object) was rendered directly as a JSX child.",
    fix:
      "Render specific primitive fields (e.g. item.name), map arrays to JSX elements, or serialize with JSON.stringify().",
    bad: `export function User({ user }: { user: { id: string; name: string } }) {
  return <div>{user}</div>; // plain object as child!
}`,
    good: `export function User({ user }: { user: { id: string; name: string } }) {
  return <div>{user.name}</div>;
}`,
  },
];

export default function RuntimeErrorsPage() {
  return (
    <DocsShell
      active="errors"
      title="Runtime Error Reference"
      lead="Every Denext client reconciler error code — compact numeric codes in production, full symbolic [DENEXT_*] diagnostics with component stacks and fixes in development."
    >
      <Callout kind="note">
        <strong>Production vs. development errors.</strong>{" "}
        Production bundles emit only a compact numeric code (<code>
          denext: error &lt;code&gt; in &lt;Component&gt;
        </code>) to keep client bundles tiny. Development builds and <code>denext/testing</code>
        {" "}
        emit the full <code>[DENEXT_*]</code>{" "}
        message with component stack, source location, actionable fix, and docs link. Pass any
        numeric or symbolic error to the <code>denext_explain_error</code>{" "}
        MCP tool for instant diagnosis.
      </Callout>

      <h2>Error Code Index</h2>
      <table>
        <thead>
          <tr>
            <th>Code</th>
            <th>Symbolic Name</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          {ERRORS.map((err) => (
            <tr key={err.name}>
              <td>
                <code>{err.code}</code>
              </td>
              <td>
                <a href={`#${err.name}`}>
                  <code>{err.name}</code>
                </a>
              </td>
              <td>{err.title}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {ERRORS.map((err) => (
        <section key={err.name} id={err.name}>
          <h2 id={`${err.name}-heading`}>
            <code>{err.name}</code> (code {err.code})
          </h2>
          <p>
            <strong>{err.title}.</strong> {err.cause}
          </p>
          <p>
            <strong>Fix:</strong> {err.fix}
          </p>
          <h3>Problem</h3>
          <Code lang="tsx">{err.bad}</Code>
          <h3>Solution</h3>
          <Code lang="tsx">{err.good}</Code>
        </section>
      ))}
    </DocsShell>
  );
}
