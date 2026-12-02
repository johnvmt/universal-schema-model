// Postgres Database Listener v0.0.3
import EventEmitter from "node:events";

class PostgresDatabaseListener extends EventEmitter {
    constructor(client) {
        super();

        this._client = client;

        this._client.on('notification', message => {
            this.emit(message.channel, message.payload);
        });

        // channels are emitted lower-cased, so the mixed case keeps this from being taken for one
        this._client.on('end', () => this.emit('connectionEnd'));

        this._listeningChannels = new Set();
    }

    async listen(channel) {
        const formattedChannel = channel.toLowerCase();
        if(!this._listeningChannels.has(formattedChannel)) {
            this._listeningChannels.add(formattedChannel);
            await this._client.query(`LISTEN "${formattedChannel}"`);
        }
    }

    async unlisten(channel = null) {
        if(channel === null) {
            this._listeningChannels.clear();
            await this._client.query(`UNLISTEN *`);
        }
        else {
            const formattedChannel = channel.toLowerCase();
            if(this._listeningChannels.has(formattedChannel))
                this._listeningChannels.delete(formattedChannel);
            await this._client.query(`UNLISTEN "${formattedChannel}"`);
        }
    }
}

export default PostgresDatabaseListener;
