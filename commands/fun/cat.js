const { SlashCommandBuilder } = require('discord.js');
const { theCatAPI } = require('../../config.json');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('cat')
        .setDescription('Random Feline'),
    async execute(interaction) {
        const body = await fetch('https://api.thecatapi.com/v1/images/search', { headers: { 'x-api-key': theCatAPI } }).then(response => response.json());
        return interaction.reply(`KITTEH! ${body[0].url}`);
    }
};