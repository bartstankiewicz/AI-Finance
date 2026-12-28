import PopupWindow from '../../components/PopupWindow.jsx'
import { shortId } from '../../utils/format.js'
import TradeDetails from './TradeDetails.jsx'
import './TradesWindow.scss'

export default function TradeDetailsWindow({ session, live, bookNames, onClosed }) {
  const { win, tradeId, row } = session
  return (
    <PopupWindow win={win} title={`Trade ${shortId(tradeId)}`} onClosed={onClosed}>
      <div className="trade-details-window">
        <TradeDetails
          tradeId={tradeId}
          row={row}
          live={live.byTrade[tradeId]}
          isLive={live.status === 'CONNECTED' || live.status === 'CONNECTING'}
          bookNames={bookNames}
          onClose={() => win.close()}
        />
      </div>
    </PopupWindow>
  )
}
