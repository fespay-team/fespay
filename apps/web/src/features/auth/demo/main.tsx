import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthApp } from '../AuthApp';
import { createFixtureAdapter, scenarios, type Scenario } from './fixtures';
import './preview.css';

function Preview() {
  const [scenario, setScenario] = useState<Scenario>('anonymous');
  const adapter = useMemo(() => createFixtureAdapter(scenario), [scenario]);
  return <>
    <div className="auth-demo-toolbar" aria-label="開発用の表示確認">
      <strong>DEMO / 認証画面の確認</strong>
      <span>仮の応答データを使用しています。登録・ログインは行いません。</span>
      <label htmlFor="auth-demo-scenario">表示する状態</label>
      <select id="auth-demo-scenario" value={scenario} onChange={event => setScenario(event.target.value as Scenario)}>
        {Object.entries(scenarios).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
    <AuthApp key={scenario} adapter={adapter} />
  </>;
}
const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
createRoot(root).render(<StrictMode><Preview /></StrictMode>);
