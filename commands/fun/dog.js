const { SlashCommandBuilder } = require('discord.js');
const { theDogAPI } = require('../../config.json');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('dog')
        .setDescription('Random Doggo'),
    async execute(interaction) {
        const body = await fetch('https://api.thedogapi.com/v1/images/search', { headers: { 'x-api-key': theDogAPI } }).then(response => response.json());
        return interaction.reply(`WOOF! ${body[0].url}`);
    }
};