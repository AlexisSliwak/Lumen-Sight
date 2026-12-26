import {useState} from 'react';
import {Eye, EyeOff, MoveUpRight} from 'lucide-react';

type Point = [number, number, number];
type Palette = [string, string, string];
const wood: Palette = ['#966e50', '#644736', '#775942'];
const slate: Palette = ['#526563', '#283d40', '#354b4d'];
const linen: Palette = ['#90a9a1', '#4f716f', '#63837f'];
const brass: Palette = ['#f6d79d', '#916e4b', '#c79c60'];
const paper: Palette = ['#d6c5a4', '#887e6e', '#c6b89c'];
const dark: Palette = ['#334d4c', '#142425', '#203331'];
const screen = ([x, z, y]: Point) => [380 + (x - z) * 57, 188 + (x + z) * 28.5 - y * 57];
const xy = (p: Point) => screen(p).join(',');
const poly = (...v: Point[]) => v.map(xy).join(' ');

function Block({at, size, colors = slate}: {at: Point; size: Point; colors?: Palette}) {
  const [x, z, y] = at;
  const [a, b, h] = size;
  const r = x + a, f = z + b, t = y + h;
  return <g stroke="#192624" strokeOpacity=".4" strokeWidth=".7" strokeLinejoin="round">
    <polygon fill={colors[1]} points={poly([x,f,y], [r,f,y], [r,f,t], [x,f,t])}/>
    <polygon fill={colors[2]} points={poly([r,f,y], [r,z,y], [r,z,t], [r,f,t])}/>
    <polygon fill={colors[0]} points={poly([x,z,t], [r,z,t], [r,f,t], [x,f,t])}/>
    <polyline fill="none" stroke="#fcf2db" strokeOpacity=".28" points={poly([x,f,t], [r,f,t], [r,z,t])}/>
  </g>;
}

function Plant({at, scale = 1}: {at: Point; scale?: number}) {
  return <g transform={`translate(${xy(at)}) scale(${scale})`}>
    <ellipse cx="0" rx="26" ry="10" fill="#0e1718" opacity=".32"/>
    <path d="M-19-26h38l-5 25Q0 7-14-1Z" fill="url(#clay)"/>
    <ellipse cy="-26" rx="19" ry="8" fill="#2d3029" stroke="#baa880" strokeWidth="2"/>
    <path d="M-1-24q1-35-20-56m20 56q12-39 29-42m-29 42q-5-39 3-64m-3 64q-21-35-41-26"
      stroke="#92af78" strokeWidth="1.4" fill="none"/>
    {[-79, -58, -34, -16, 10, 38, 58, 81, -99, 109].map((angle, i) =>
      <g key={angle} transform={`translate(0,${-50 + i * 1.43}) rotate(${angle}) scale(${1.12 - i * .04})`}>
        <path d="M0 0Q-23-27 0-52Q21-18 0 0" fill={['#638967', '#44745b', '#92ac7a', '#558466'][i % 4]}/>
        <path d="M0 0Q-1-28 0-52Q21-18 0 0" fill="#183a31" opacity=".38"/>
      </g>)}
  </g>;
}

function Interior({blocked}: {blocked: boolean}) {
  const eye: Point = [1.24, 4.18, 1.62];
  const end: Point = [5.16, 1.26, 1.14];
  const face: Point = [2.74, 3.063, 1.436];
  const height = blocked ? 1.95 : .86;
  return <svg className="interior" viewBox="0 -12 766 555" role="img"
      aria-label={blocked ? 'A partition blocks the simulated eye-to-desk ray' : 'A simulated eye-to-desk ray reaches the lamp’s activation zone'}>
    <defs>
      <linearGradient id="back" x2="1" y2="1">
        <stop stopColor="#425a57"/><stop offset="1" stopColor="#243333"/>
      </linearGradient>
      <linearGradient id="side" x2="0" y2="1">
        <stop stopColor="#263738"/><stop offset="1" stopColor="#182628"/>
      </linearGradient>
      <linearGradient id="sky" x2="0" y2="1">
        <stop stopColor="#4c7190"/><stop offset=".6" stopColor="#ceada1"/><stop offset="1" stopColor="#ffdd94"/>
      </linearGradient>
      <linearGradient id="clay">
        <stop stopColor="#92755d"/><stop offset=".7" stopColor="#d6b887"/><stop offset="1" stopColor="#a48963"/>
      </linearGradient>
      <radialGradient id="pool">
        <stop stopColor="#fff4bb" stopOpacity=".96"/><stop offset=".27" stopColor="#ffc064" stopOpacity=".63"/>
        <stop offset=".67" stopColor="#ffad57" stopOpacity=".18"/><stop offset="1" stopColor="#ff9150" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id="beam"><stop stopColor="#a0ffdc" stopOpacity=".52"/><stop offset="1" stopColor="#abffe0" stopOpacity="0"/></linearGradient>
      <pattern id="planks" patternUnits="userSpaceOnUse" width="104" height="26" patternTransform="matrix(1 .5 -1 .5 0 0)">
        <rect width="104" height="26" fill="#605649"/>
        <path d="M0 0h104M0 13h104M0 0v13m48 0v13" stroke="#312f2b" strokeWidth="1" opacity=".66"/>
        <path d="M0 1.3h104M0 14.3h104" stroke="#d8af80" opacity=".18"/>
        <path d="M6 5q12-3 34 0t46-1M12 21q45-6 68 0M29 8h59" stroke="#b09a74" strokeWidth=".6" fill="none" opacity=".27"/>
      </pattern>
      <filter id="soft" x="-150%" y="-150%" width="400%" height="400%">
        <feGaussianBlur stdDeviation="7"/>
      </filter>
    </defs>
    <ellipse cx="384" cy="374" rx="305" ry="96" fill="#000" opacity=".28" filter="url(#soft)"/>
    <Block at={[0,0,-.23]} size={[6.2,5.6,.23]} colors={['url(#planks)', '#344441', '#465952']}/>
    <Block at={[0,-.14,0]} size={[6.2,.14,2.98]} colors={['#6c7971','url(#back)', '#57655d']}/>
    <Block at={[-.14,-.14,0]} size={[.14,5.74,2.98]} colors={['#77847a', '#63736b','url(#side)']}/>
    <Block at={[0,0,0]} size={[6.2,.05,.09]} colors={dark}/>
    <Block at={[0,0,0]} size={[.05,5.6,.09]} colors={dark}/>
    <g transform="matrix(1 -.5 0 1 115 168)">
      <rect x="-6" y="-6" width="211" height="116" rx="2" fill="#4a5b59"/>
      <rect width="199" height="104" fill="url(#sky)"/>
      <circle cx="124" cy="56" r="19" fill="#fff0c5"/>
      <path d="M0 64L23 57 63 62 92 48 161 75 199 66V104H0Z" fill="#947e80"/>
      <path d="M0 79l21-12 30 4 38 11 54-18 32-3 24-12v55H0Z" fill="#5c6471"/>
      <path d="M0 72h17V59h7v25h17V68h29v24h9V80h36v14h22V68h16v9h13V56h13V77h20v27H0Z" fill="#334951"/>
      <path d="M22 69h2m24 6h3m5 0h3m5 7h3m22 5h6m47-12h5m26-9h3m-3 7h3m16 13h3"
        stroke="#fee3a2" strokeWidth="3"/>
      <rect width="199" height="104" fill="none" stroke="#1a292b" strokeWidth="6"/>
      <path d="M63 0v104m73 0V0M0 28h199" stroke="#233536" strokeWidth="4"/>
    </g>
    <Block at={[0,1.03,.82]} size={[.17,3.77,.09]} colors={wood}/>
    <g transform="matrix(1 .5 0 1 448 91)">
      <rect width="75" height="94" fill="#192f2f" stroke="#b4936c" strokeWidth="2"/>
      <rect x="7" y="7" width="61" height="80" fill="#b0b99f"/>
      <circle cx="43" cy="35" r="16" fill="#db8459"/>
      <path d="M7 61L20 42 47 75 68 59V87H7Z" fill="#336559"/>
      <path d="M7 79L45 50 68 67V87H7Z" fill="#254744"/>
    </g>
    <Block at={[1.42,1.37,.005]} size={[3.42,3.3,.025]} colors={['#63736a','#46554e','#74816f']}/>
    {Array.from({length: 11}, (_, i) =>
      <path key={i} d={`M${xy([1.56+i*.31,1.52,.04])}l-170 85`} stroke="#bcc09d" strokeWidth="1" opacity=".32"/>)}
    <Plant at={[.59,.67,.02]} scale={.92}/>
    <Block at={[.22,1.76,.04]} size={[1.01,2.89,.38]}/>
    <Block at={[.14,1.77,.25]} size={[.27,2.89,.63]} colors={linen}/>
    {[1.87, 2.79, 3.71].map(z => <g key={z}>
      <Block at={[.43,z,.42]} size={[.84,.86,.13]} colors={linen}/>
      <Block at={[.31,z,.54]} size={[.23,.86,.43]} colors={linen}/>
    </g>)}
    <Block at={[.2,1.55,.18]} size={[1.13,.3,.51]} colors={slate}/>
    <Block at={[.2,4.58,.18]} size={[1.13,.3,.51]} colors={slate}/>
    <Block at={[.5,2.36,.55]} size={[.25,.4,.35]} colors={brass}/>
    <Plant at={[.39,5.27,0]} scale={.63}/>
    <Block at={[4.12,.31,.02]} size={[.56,1.62,.81]} colors={wood}/>
    <Block at={[5.62,.31,.02]} size={[.17,1.62,.81]} colors={wood}/>
    <Block at={[4.03,.24,.82]} size={[1.9,1.77,.12]} colors={['#b88b5f','#765538','#986c46']}/>
    <Block at={[4.3,1.37,.95]} size={[.6,.42,.04]} colors={paper}/>
    <Block at={[4.86,.67,.95]} size={[.56,.36,.06]} colors={dark}/>
    <Block at={[4.99,.7,1.01]} size={[.35,.15,.18]} colors={slate}/>
    <Block at={[4.39,.68,1.18]} size={[1.14,.09,.64]} colors={dark}/>
    <Block at={[4.45,.78,1.24]} size={[1.02,.012,.51]} colors={['#658989','#486562','#596e64']}/>
    <Block at={[5.59,1.48,.94]} size={[.095,.095,.72]} colors={brass}/>
    <Block at={[5.38,1.29,1.6]} size={[.49,.47,.26]} colors={blocked ? slate : ['#fff2c1','#ffd28a','#ffe9aa']}/>
    <Block at={[4.35,2.1,.03]} size={[.53,.54,.49]} colors={dark}/>
    <Block at={[4.24,2.04,.51]} size={[.82,.73,.12]} colors={linen}/>
    <Block at={[4.24,2.66,.52]} size={[.82,.13,.46]} colors={slate}/>
    <Block at={[2.74,2.1,.03]} size={[.37,1.8,height]} colors={wood}/>
    {Array.from({length: 10}, (_, i) => <Block key={i} at={[3.105,2.12+i*.18,.06]}
      size={[.028,.04,height-.02]} colors={wood}/>)}
    <Block at={[2.68,2.05,height]} size={[.51,1.91,.066]} colors={paper}/>
    <Plant at={[2.94,2.37,height+.065]} scale={.42}/>
    <Block at={[2.78,3.21,height+.065]} size={[.33,.49,.072]} colors={dark}/>
    <Block at={[2.77,3.25,height+.137]} size={[.35,.43,.04]} colors={brass}/>
    <Block at={[5.48,3.91,.04]} size={[.54,1.28,.72]} colors={wood}/>
    <Plant at={[5.72,4.47,.77]} scale={.85}/>
    {!blocked && <g>
      <circle cx="613" cy="294" r="156" fill="url(#pool)" opacity=".79"/>
      <ellipse cx="603" cy="317" rx="135" ry="65" fill="url(#pool)" opacity=".68"/>
    </g>}
    <g fill={blocked ? '#a8b6b4' : '#ffcf82'} fillOpacity=".12" stroke={blocked ? '#a8b6b4' : '#ffdf9e'}
      strokeDasharray="4 4" strokeWidth="1.4">
      <polygon points={poly([4.1,.38,1.14], [5.86,.38,1.14], [5.86,1.93,1.14], [4.1,1.93,1.14])}/>
    </g>
    <g transform={`translate(${xy(eye)})`}>
      <path d="M0 0v92" stroke="#c8fff0" strokeWidth="1" strokeDasharray="3 5" opacity=".7"/>
      <ellipse cy="92" rx="20" ry="10" fill="#b1ffe2" opacity=".21"/>
      <circle r="16" fill="#1c3b39" stroke="#beffea" strokeWidth="1.7"/>
      <circle r="26" fill="none" stroke="#b3f7df" strokeDasharray="2 4" opacity=".82"/>
      <circle r="6" fill="#c1ffe5"/>
    </g>
    <g strokeLinecap="round">
      <path d={`M${xy(eye)} L${xy(blocked ? face : end)}`} stroke="#9dffe4" strokeWidth="10" filter="url(#soft)"/>
      <path d={`M${xy(eye)} L${xy(blocked ? face : end)}`} stroke="#c2ffe6" strokeWidth="2.5"/>
      {!blocked && <polygon points={poly(eye, [5.23,1.26,.87], [5.23,1.26,1.41])} fill="url(#beam)"/>}
      {blocked && <path d={`M${xy(face)} L${xy(end)}`} stroke="#ffe3b0" strokeWidth="1.2" strokeDasharray="5 8" opacity=".6"/>}
      <circle cx="0" cy="0" r="6" transform={`translate(${xy(blocked ? face : end)})`}
        fill={blocked ? '#ffba85' : '#cdfde9'} stroke="#273c38" strokeWidth="1.5"/>
    </g>
    <g fill="#112324" stroke="#556b65">
      <rect x="141" y="134" width="149" height="32" rx="8"/>
      <rect x="544" y="137" width="122" height="32" rx="8"/>
      <path d="M212 166v45M604 169v65" fill="none" stroke="#b9d8cb" strokeDasharray="2 4"/>
    </g>
    <g fontSize="13" fontWeight="500" textAnchor="middle">
      <text x="215" y="155" fill="#b0f2d8">Eye height · 1.62 m</text>
      <text x="605" y="158" fill="#ffe2a4">Desk zone</text>
    </g>
  </svg>;
}

/** An isolated example. The controller is never queried or commanded from this view. */
export function Atelier({open}: {open: () => void}) {
  const [blocked, change] = useState(false);
  return <div className="atelier">
    <div className="art-label"><span className="eyebrow">Interactive example</span>
      <button className="plain" onClick={open}>Open study <MoveUpRight size={15}/></button></div>
    <Interior blocked={blocked}/>
    <div className="art-foot">
      <div aria-live="polite" className={blocked ? 'amber' : 'mint'}>
        {blocked ? <EyeOff size={18}/> : <Eye size={18}/>}
        {blocked ? 'Sight blocked' : 'Clear sightline'}
      </div>
      <button className="ghost" data-test="partition" aria-pressed={blocked} onClick={() => change(!blocked)}>
        {blocked ? 'Lower partition' : 'Raise partition'}
      </button>
    </div>
  </div>;
}
