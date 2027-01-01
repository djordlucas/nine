import { useEffect } from 'preact/hooks';
import { LocationProvider, Router, Route, useLocation, useRoute } from 'preact-iso';
import { api, auth, checkSession, get } from './api/client';
import { connect, disconnect } from './api/events';
import { ConfirmHost } from './components/Confirm';
import { Shell } from './components/Shell';
import { Builder } from './pages/Builder';
import { Dashboard } from './pages/Dashboard';
import { Data } from './pages/Data';
import { Agents } from './pages/Agents';
import { Inbox } from './pages/Inbox';
import { Journal } from './pages/Journal';
import { Login } from './pages/Login';
import { NotFound } from './pages/NotFound';
import { System } from './pages/System';
import { param } from './pages/Processes';

/** Old /system/journal links: the journal is its own section now. */
function JournalRedirect() {
  const { route } = useLocation();
  useEffect(() => {
    route('/journal', true);
  }, []);
  return null;
}

/** Old /goals links: the goals view lives in the Agents section now. */
function GoalRedirect() {
  const { params } = useRoute();
  const { route } = useLocation();
  const id = param(params.id as string | undefined) ?? '';
  useEffect(() => {
    route(id ? `/processes/${encodeURIComponent(`goal:${id}`)}` : '/conversations/goals', true);
  }, [id]);
  return null;
}

/** Old /builder/goals links: the goals view lives in the Agents section now. */
function GoalsRedirect() {
  const { route } = useLocation();
  useEffect(() => {
    route('/conversations/goals', true);
  }, []);
  return null;
}

/** Old /goals/workflows/:id links: workflows show in the conversation that runs them. */
function WorkflowRedirect() {
  const { route } = useLocation();
  useEffect(() => {
    route('/conversations', true);
  }, []);
  return null;
}

/** Old /tools links: the Tools section moved into the Builder (adr/agents-concept.md A8). */
function ToolsRedirect() {
  const { path, route } = useLocation();
  const { params } = useRoute();
  const name = param(params.name as string | undefined);
  useEffect(() => {
    if (path.startsWith('/tools/plugins')) route('/builder/tools/plugins', true);
    else if (path.startsWith('/tools/skills')) route(name ? `/builder/skills/${encodeURIComponent(name)}` : '/builder/skills', true);
    else route(name ? `/builder/tools/${encodeURIComponent(name)}` : '/builder/tools', true);
  }, [path, name]);
  return null;
}

/** Old /board links: a board is local to its session, so land on that agent's page. */
function BoardRedirect() {
  const { params } = useRoute();
  const { route } = useLocation();
  const id = param(params.id as string | undefined);
  useEffect(() => {
    if (!id) {
      route('/conversations', true);
      return;
    }
    void get(api.GET('/board/{id}', { params: { path: { id } } }), 'the task')
      .then((t) => route(t?.posted_by ? `/conversations/${encodeURIComponent(t.posted_by)}` : '/conversations', true))
      .catch(() => route('/conversations', true));
  }, [id]);
  return null;
}

export function App() {
  useEffect(() => {
    void checkSession();
  }, []);

  // One event stream per tab, open while signed in.
  const signedIn = auth.value === 'signed-in';
  useEffect(() => {
    if (!signedIn) return;
    connect();
    return disconnect;
  }, [signedIn]);

  switch (auth.value) {
    case 'checking':
      return null;
    case 'unreachable':
      return (
        <div class="card standalone" role="alert">
          <p>The Nine API is not answering. Is the daemon running?</p>
          <button class="button" type="button" onClick={() => void checkSession()}>
            Retry
          </button>
        </div>
      );
    case 'signed-out':
      return <Login />;
  }

  return (
    <LocationProvider>
      <Shell>
        <Router>
          <Route path="/" component={Dashboard} />
          <Route path="/inbox" component={Inbox} />
          <Route path="/journal" component={Journal} />
          <Route path="/system/journal" component={JournalRedirect} />
          <Route path="/conversations/goals" component={Agents} />
          <Route path="/conversations/:id" component={Agents} />
          <Route path="/conversations" component={Agents} />
          <Route path="/processes/:id/session" component={Agents} />
          <Route path="/processes/:id" component={Agents} />
          <Route path="/processes" component={Agents} />
          <Route path="/board/new" component={BoardRedirect} />
          <Route path="/board/:id" component={BoardRedirect} />
          <Route path="/board" component={BoardRedirect} />
          <Route path="/goals/workflows/:id" component={WorkflowRedirect} />
          <Route path="/goals/:id" component={GoalRedirect} />
          <Route path="/goals" component={GoalRedirect} />
          <Route path="/builder/tools/plugins" component={Builder} />
          <Route path="/builder/tools/:name" component={Builder} />
          <Route path="/builder/tools" component={Builder} />
          <Route path="/tools/plugins" component={ToolsRedirect} />
          <Route path="/tools/skills/:name" component={ToolsRedirect} />
          <Route path="/tools/skills" component={ToolsRedirect} />
          <Route path="/tools/:name" component={ToolsRedirect} />
          <Route path="/tools" component={ToolsRedirect} />
          <Route path="/data/database/:table" component={Data} />
          <Route path="/data/*" component={Data} />
          <Route path="/data" component={Data} />
          <Route path="/builder/goals" component={GoalsRedirect} />
          <Route path="/builder/agents/:id" component={Builder} />
          <Route path="/builder/agents" component={Builder} />
          <Route path="/builder/roles/:name" component={Builder} />
          <Route path="/builder/roles" component={Builder} />
          <Route path="/builder/skills/:name" component={Builder} />
          <Route path="/builder/skills" component={Builder} />
          <Route path="/builder/data/new" component={Builder} />
          <Route path="/builder/data" component={Builder} />
          <Route path="/builder" component={Builder} />
          <Route path="/system/sessions/:id" component={System} />
          <Route path="/system/docs/:id" component={System} />
          <Route path="/system/spec/:id" component={System} />
          <Route path="/system/*" component={System} />
          <Route path="/system" component={System} />
          <Route default component={NotFound} />
        </Router>
        <ConfirmHost />
      </Shell>
    </LocationProvider>
  );
}
