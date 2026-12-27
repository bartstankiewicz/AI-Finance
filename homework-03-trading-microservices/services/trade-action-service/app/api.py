from bottle import Bottle, request, response


class TradeActionApi(Bottle):
    def __init__(self, trade_action_queue, stats):
        super().__init__()
        self.trade_action_queue = trade_action_queue
        self.stats = stats
        self.route('/health', method='GET', callback=self.health)
        self.route('/trade-actions', method='POST', callback=self.trade_actions)
        self.route('/trade-actions/batch', method='POST', callback=self.trade_actions_batch)
        self.route('/trade-actions/<client_request_id>', method='GET', callback=self.trade_action_outcome)
        self.route('/queue/status', method='GET', callback=self.queue_status)
        self.route('/stats', method='GET', callback=self.get_stats)

    def health(self):
        """Health check requested"""
        health_status = {
            "service": "trade-action-service",
            "status": "UP"
        }
        return health_status

    def trade_actions(self):
        """Queue a single trade action"""
        action_data = request.json
        if not action_data:
            response.status = 400
            return {"error": "Request body is required"}
        try:
            self.trade_action_queue.put(action_data)
            response.status = 202
            return {"message": "Trade action queued successfully"}
        except Exception as e:
            response.status = 500
            return {"error": f"Failed to queue trade action: {str(e)}"}
    
    def trade_actions_batch(self):
        """Queue a batch of trade actions"""
        action_data_list = request.json
        if not action_data_list or not isinstance(action_data_list, list):
            response.status = 400
            return {"error": "Request body must be a list of trade actions"}
        try:
            for action_data in action_data_list:
                self.trade_action_queue.put(action_data)
            response.status = 202
            return {"message": "Trade actions queued successfully"}
        except Exception as e:
            response.status = 500
            return {"error": f"Failed to queue trade action: {str(e)}"}

    def trade_action_outcome(self, client_request_id):
        """Worker result of a queued action (OPENED + trade_id, REJECTED + message, ...)"""
        entry = self.stats.outcome(client_request_id)
        if entry is None:
            response.status = 404
            return {"error": f"{client_request_id} is still queued or unknown"}
        return {key: entry.get(key) for key in ("client_request_id", "trade_id", "outcome", "message", "finished_at")}

    def queue_status(self):
        """Get the current status of the trade action queue"""
        queue_size = self.trade_action_queue.get_size()
        status = {
            "message": "Queue status retrieved",
            "queue_size": queue_size
        }
        if queue_size == 0:
            status["message"] = "Queue is empty"

        return status

    def get_stats(self):
        """Worker processing metrics since service start"""
        return self.stats.snapshot(self.trade_action_queue.get_size())
